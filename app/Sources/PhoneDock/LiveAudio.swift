import Foundation
import AVFoundation
import Observation
import os

// The sound of the device on screen: `GET /v1/devices/:id/audio` (docs/API.md "Live audio") streams what the phone plays
// as 16-bit PCM, framed like live video, and AVAudioEngine plays it. One LiveAudio for the whole app (AppModel.audio), so
// two phones never play over each other.

/// The wire format: live video's messages (VideoWire.Reader), with these types.
enum AudioWire {
    static let contentType = "application/vnd.phonedock.audio"
    static let format: UInt8 = 1, pcm: UInt8 = 3   // state and ping: as in VideoWire
}

/// Sound that has arrived and hasn't been played. The network fills it unevenly and the audio device empties it
/// steadily, so it holds a little back before it starts, starts over when it runs dry, and skips ahead when it has
/// fallen behind (a stall, or a phone whose clock runs faster than the Mac's). Wherever that breaks the wave, it blends
/// from the last value played: no clicks.
/// Written on the network queue, read on the audio thread.
final class AudioJitterBuffer: @unchecked Sendable {
    let channels: Int
    /// Frames held back before playing, and the most ever kept: more is delay the listener would hear.
    private(set) var target: Int
    private(set) var limit: Int
    private let ramp: Int
    private let margin: Int
    private var ring: [Int16]
    private let capacity: Int
    private var head = 0
    private var fill = 0
    private var playing = false
    /// The last value played per channel, the value being blended from, and how far along that is (`ramp`: done).
    private var last: [Float], from: [Float], blend: Int
    private var closing = false
    private var skips = 0, dries = 0, peakLevel: Int32 = 0
    private let lock: os_unfair_lock_t

    struct Stats: Equatable { var skips = 0, dries = 0, bufferedFrames = 0; var peak = 0.0 }

    init(sampleRate: Int, channels: Int) {
        self.channels = channels
        target = sampleRate * 60 / 1000
        limit = sampleRate * 150 / 1000
        margin = sampleRate * 20 / 1000
        ramp = sampleRate * 5 / 1000
        blend = ramp
        last = [Float](repeating: 0, count: channels)
        from = last
        capacity = sampleRate
        ring = [Int16](repeating: 0, count: capacity * channels)
        lock = .allocate(capacity: 1)
        lock.initialize(to: os_unfair_lock())
    }

    deinit { lock.deallocate() }

    private func locked<T>(_ f: () -> T) -> T { os_unfair_lock_lock(lock); defer { os_unfair_lock_unlock(lock) }; return f() }

    /// Interleaved s16le frames, as they came.
    func write(_ pcm: Data) {
        let frames = min(pcm.count / (2 * channels), capacity)
        guard frames > 0 else { return }
        pcm.withUnsafeBytes { raw in
            locked {
                let skipped = pcm.count / (2 * channels) - frames
                if fill + frames > capacity { drop(fill + frames - capacity) }
                var tail = (head + fill) % capacity
                for i in 0..<frames {
                    for c in 0..<channels {
                        let v = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: ((skipped + i) * channels + c) * 2, as: Int16.self))
                        ring[tail * channels + c] = v
                        peakLevel = max(peakLevel, abs(Int32(v)))
                    }
                    tail += 1; if tail == capacity { tail = 0 }
                }
                fill += frames
                if fill > limit { drop(fill - target); skips += 1; startBlend() }
            }
        }
    }

    private func startBlend() { for c in 0..<channels { from[c] = last[c] }; blend = 0 }
    private func drop(_ n: Int) { head = (head + n) % capacity; fill -= n }

    /// Fills one buffer per channel. False: only silence (nothing to play yet, or it ran dry).
    func read(_ frames: Int, into out: [UnsafeMutablePointer<Float>]) -> Bool {
        locked {
            // An output that asks for more at a time (AirPods) needs more held back.
            if frames + margin > target { let more = frames + margin - target; target += more; limit += more }
            if closing, playing { playing = false; fill = 0; startBlend() }
            // What piled up while the output was starting would be delay for as long as the sound lasts.
            if !playing, fill >= target, !closing { drop(fill - target); playing = true; startBlend() }
            let n = playing ? min(frames, fill) : 0
            let audible = n > 0 || blend < ramp || playing
            for i in 0..<frames {
                if playing, i == n { playing = false; dries += 1; startBlend() }
                let g = Float(blend) / Float(ramp)
                for c in 0..<channels {
                    let v = i < n ? Float(ring[head * channels + c]) / 32768 : 0
                    last[c] = blend < ramp ? from[c] * (1 - g) + v * g : v
                    if c < out.count { out[c][i] = last[c] }
                }
                if blend < ramp { blend += 1 }
                if i < n { head += 1; if head == capacity { head = 0 } }
            }
            fill -= n
            return audible
        }
    }

    /// The listener left: fade out within the next read and play nothing more.
    func close() { locked { closing = true } }

    /// Counts since the last call.
    func takeStats() -> Stats {
        locked {
            let s = Stats(skips: skips, dries: dries, bufferedFrames: fill, peak: Double(peakLevel) / 32768)
            skips = 0; dries = 0; peakLevel = 0
            return s
        }
    }
}

/// Plays one stream on the Mac's current output. The engine runs only while there is sound: a running one keeps the Mac
/// awake and holds on to AirPods. All on `queue`.
final class AudioPlayer: @unchecked Sendable {
    let queue = DispatchQueue(label: "dev.phonedock.audio", qos: .userInteractive)
    /// Self-tests run in the background of someone's Mac: they render, inaudibly.
    private let volume: Float
    private let quietAfter: TimeInterval
    private(set) var buffer: AudioJitterBuffer?
    private var sampleRate = 0
    private var engine: AVAudioEngine?
    private var observer: NSObjectProtocol?
    private var quiet: DispatchWorkItem?
    private var retryAt = Date.distantPast
    private(set) var starts = 0

    init(volume: Float = 1, quietAfter: TimeInterval = 5) { self.volume = volume; self.quietAfter = quietAfter }

    var isRunning: Bool { engine?.isRunning == true }

    func setFormat(sampleRate: Int, channels: Int) {
        stopEngine()
        self.sampleRate = sampleRate
        buffer = AudioJitterBuffer(sampleRate: sampleRate, channels: channels)
    }

    func play(_ pcm: Data) {
        guard let buffer else { return }
        buffer.write(pcm)
        if engine == nil, Date() >= retryAt { startEngine(buffer) }
        quiet?.cancel()
        let w = DispatchWorkItem { [weak self] in self?.stopEngine() }
        quiet = w
        queue.asyncAfter(deadline: .now() + quietAfter, execute: w)
    }

    /// Fades out, then lets the output go.
    func stop() {
        quiet?.cancel(); quiet = nil
        guard let b = buffer else { return }
        b.close()
        buffer = nil
        let e = engine
        queue.asyncAfter(deadline: .now() + 0.1) { [self] in if engine === e { stopEngine() } }
    }

    private func startEngine(_ buffer: AudioJitterBuffer) {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(sampleRate), channels: AVAudioChannelCount(buffer.channels)) else { return }
        let e = AVAudioEngine()
        let source = AVAudioSourceNode(format: format) { silence, _, frames, list in
            let out = UnsafeMutableAudioBufferListPointer(list).compactMap { $0.mData?.assumingMemoryBound(to: Float.self) }
            if !buffer.read(Int(frames), into: out) { silence.pointee = true }
            return noErr
        }
        e.attach(source)
        e.connect(source, to: e.mainMixerNode, format: format)
        e.mainMixerNode.outputVolume = volume
        do { try e.start() } catch {
            FileHandle.standardError.write(Data("[audio] can’t play: \(error.localizedDescription)\n".utf8))
            retryAt = Date().addingTimeInterval(2)   // no output device right now
            return
        }
        engine = e
        starts += 1
        // Headphones plugged in, AirPods connected, a new sample rate: the engine has stopped itself. Start over on what
        // is now the output (not from inside the notification: releasing the engine there can deadlock).
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: e, queue: nil) { [weak self, weak e] _ in
            self?.queue.async { [weak self] in
                guard let self, let e, engine === e else { return }
                stopEngine()
                if let b = self.buffer { startEngine(b) }
            }
        }
    }

    private func stopEngine() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        engine?.stop()
        engine = nil
    }
}

/// Sound on or off for the device on screen. Off is remembered per device; on is the default.
@MainActor
@Observable
final class LiveAudio {
    enum State: Equatable {
        case off, connecting, on
        /// Why there is no sound to turn on.
        case unavailable(String)
    }
    private(set) var state = State.off
    private(set) var deviceId: String?
    private(set) var muted: Set<String>
    @ObservationIgnored let player: AudioPlayer
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private let defaults: UserDefaults
    private static let mutedKey = "audio.muted"

    init(defaults: UserDefaults = .standard, player: AudioPlayer? = nil) {
        self.defaults = defaults
        self.player = player ?? AudioPlayer(volume: SelfTest.enabled ? 0 : 1)
        muted = Set(defaults.stringArray(forKey: Self.mutedKey) ?? [])
    }

    func setMuted(_ m: Bool, _ id: String) {
        if m { muted.insert(id) } else { muted.remove(id) }
        defaults.set(muted.sorted(), forKey: Self.mutedKey)
    }

    /// Plays this device, and only this one, while it runs and isn't muted. Safe to call on every change.
    func run(client: DaemonClient?, device: Device) {
        let want = client != nil && device.isRunning && device.can("audio") && !muted.contains(device.id)
        if want, deviceId == device.id, task != nil { return }
        cancel()
        deviceId = device.id
        guard want, let client else { return }
        state = .connecting
        let id = device.id
        task = Task { [weak self] in await self?.loop(client, id) }
    }

    /// The view of this device went away. A switch shows the next device first, which has taken over by then.
    func stop(_ id: String) { if deviceId == id { cancel(); deviceId = nil } }

    private func cancel() {
        task?.cancel(); task = nil
        state = .off
    }

    /// Reconnects while the device stays on screen: the daemon restarted, Android's sound service did, a cable came loose.
    private func loop(_ c: DaemonClient, _ id: String) async {
        var failures = 0
        while !Task.isCancelled {
            let (end, played) = await connect(c, id)
            if Task.isCancelled { return }
            if played { failures = 0 }
            failures += 1
            switch end {
            case .unsupported:
                state = .unavailable("Sound isn’t available from this device")
                return
            case .sourceFailed(let e) where ["audio_unsupported", "not_supported"].contains(e.code):
                state = .unavailable(e.message)
                return
            case .sourceFailed(let e): if failures > 1 { state = .unavailable(e.message) }
            case .failed: state = failures > 2 ? .unavailable("No sound is coming from the device. Trying again…") : .connecting
            }
            try? await Task.sleep(for: .seconds(min(15, 0.5 * pow(2, Double(failures - 1)))))
        }
    }

    /// One connection, until it ends or the task is cancelled. Sound never touches the main thread.
    private func connect(_ c: DaemonClient, _ id: String) async -> (VideoConnection.End, Bool) {
        guard let req = try? c.audioRequest(id) else { return (.unsupported, false) }
        let player = self.player
        let (events, cont) = AsyncStream.makeStream(of: VideoConnection.End?.self)   // nil: the format came
        let conn = VideoConnection(request: req, contentType: AudioWire.contentType, queue: player.queue, onMessage: { m in
            switch m.type {
            case AudioWire.format:
                guard let o = try? JSONSerialization.jsonObject(with: m.payload) as? [String: Any], o["encoding"] as? String == "s16le",
                      let rate = o["sampleRate"] as? Int, let channels = o["channels"] as? Int, (8000...192_000).contains(rate), (1...2).contains(channels) else { return }
                player.setFormat(sampleRate: rate, channels: channels)
                cont.yield(nil)
            case AudioWire.pcm: player.play(m.payload)
            default: break   // ping
            }
        }, onEnd: { e in player.stop(); cont.yield(e); cont.finish() })
        conn.start()
        var played = false
        let end: VideoConnection.End? = await withTaskCancellationHandler {
            for await e in events {
                if let e { return e }
                played = true
                if !Task.isCancelled { state = .on }
            }
            return nil
        } onCancel: { conn.cancel() }
        conn.cancel()
        return (end ?? .failed(CancellationError()), played)
    }
}

/// How the toolbar and the Device menu show a device's sound.
struct SoundStatus: Equatable {
    let symbol: String
    /// What a click does, as a menu item or a button.
    let action: String
    let help: String
    let enabled: Bool

    @MainActor
    init(_ d: Device, _ audio: LiveAudio) {
        let muted = audio.muted.contains(d.id)
        action = muted ? "Unmute Sound" : "Mute Sound"
        guard d.can("audio") else {
            (symbol, enabled) = ("speaker.slash", false)
            help = Self.whyNot(d)
            return
        }
        enabled = d.isRunning
        if case .unavailable(let why) = audio.state, audio.deviceId == d.id, d.isRunning {
            (symbol, help) = ("speaker.badge.exclamationmark", why)
        } else {
            symbol = muted ? "speaker.slash" : "speaker.wave.2"
            help = "\(action) (⇧⌘M)"
        }
    }

    static func whyNot(_ d: Device) -> String {
        switch d.backend {
        case "ios-simulator": return "The simulator plays its own sound on this Mac"
        case "ios-device": return "Sound plays on the iPhone"
        case "android-device", "android-emulator": return "Sound needs Android 11 or later"
        default: return "Sound isn’t available from this device"
        }
    }
}

extension DaemonClient {
    /// `GET /v1/devices/:id/audio` (streamed; the daemon pings every second).
    func audioRequest(_ id: String) throws -> URLRequest {
        var r = try request("GET", dev(id, "/audio"), timeout: 8, observe: true)
        r.setValue(AudioWire.contentType, forHTTPHeaderField: "Accept")
        return r
    }
}
