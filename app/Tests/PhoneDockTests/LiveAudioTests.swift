import AVFoundation
import XCTest
@testable import PhoneDock

final class LiveAudioTests: XCTestCase {
    private let rate = 48_000

    /// `frames` stereo frames, every sample `value`.
    private func pcm(_ frames: Int, _ value: Int16 = 16_384) -> Data {
        var d = Data(capacity: frames * 4)
        for _ in 0..<frames * 2 { withUnsafeBytes(of: value.littleEndian) { d.append(contentsOf: $0) } }
        return d
    }

    private func read(_ b: AudioJitterBuffer, _ frames: Int) -> (played: Bool, left: [Float], right: [Float]) {
        var l = [Float](repeating: 9, count: frames), r = l
        let played = l.withUnsafeMutableBufferPointer { lp in
            r.withUnsafeMutableBufferPointer { rp in b.read(frames, into: [lp.baseAddress!, rp.baseAddress!]) }
        }
        return (played, l, r)
    }

    private func assertNoClicks(_ x: [Float], line: UInt = #line) {
        for i in 1..<x.count where abs(x[i] - x[i - 1]) > 0.01 { XCTFail("a click at frame \(i): \(x[i - 1]) → \(x[i])", line: line); return }
    }

    // MARK: Framing

    func testAudioMessagesSurviveAnyChunking() {
        func message(_ type: UInt8, _ body: Data) -> Data {
            var h = Data([type, 0, 1, 0])
            withUnsafeBytes(of: UInt32(body.count).bigEndian) { h.append(contentsOf: $0) }
            withUnsafeBytes(of: UInt64(7).bigEndian) { h.append(contentsOf: $0) }
            return h + body
        }
        let sound = pcm(480, 123)
        let wire = message(AudioWire.format, Data(#"{"sampleRate":48000,"channels":2,"encoding":"s16le"}"#.utf8)) + message(AudioWire.pcm, sound) + message(VideoWire.ping, Data())
        for size in [1, 7, 16, 1000, wire.count] {
            var reader = VideoWire.Reader(), got: [VideoWire.Message] = []
            var i = 0
            while i < wire.count { let e = min(i + size, wire.count); got += reader.push(Data(wire[i..<e])); i = e }
            XCTAssertEqual(got.map(\.type), [AudioWire.format, AudioWire.pcm, VideoWire.ping], "chunks of \(size)")
            XCTAssertEqual(got[1].payload, sound)
        }
    }

    // MARK: Buffer

    func testHoldsBackThenPlaysAndKeepsChannelsApart() {
        let b = AudioJitterBuffer(sampleRate: rate, channels: 2)
        b.write(pcm(b.target - 1))
        let early = read(b, 480)
        XCTAssertFalse(early.played)
        XCTAssertEqual(early.left, [Float](repeating: 0, count: 480))
        var lr = Data()
        for _ in 0..<480 { for v in [Int16(8192), -16_384] { withUnsafeBytes(of: v.littleEndian) { lr.append(contentsOf: $0) } } }
        let c = AudioJitterBuffer(sampleRate: rate, channels: 2)
        for _ in 0..<8 { c.write(lr) }
        _ = read(c, 480)   // ramps in
        let r = read(c, 480)
        XCTAssertTrue(r.played)
        XCTAssertEqual(r.left[100], 0.25); XCTAssertEqual(r.right[100], -0.5)
    }

    func testStartAndDryEndAreRamped() {
        let b = AudioJitterBuffer(sampleRate: rate, channels: 2)
        for extra in [0, 100] {   // runs dry exactly at the end of a read, and inside one
            b.write(pcm(b.target + extra))
            var all: [Float] = []
            for _ in 0..<8 { all += read(b, 480).left }
            XCTAssertEqual(all[0], 0)
            XCTAssertEqual(all.max(), 0.5)
            XCTAssertEqual(all.last, 0)
            assertNoClicks(all)
            XCTAssertEqual(b.takeStats().dries, 1)
        }
        b.write(pcm(480))
        XCTAssertFalse(read(b, 480).played, "holds back again after running dry")
    }

    func testNeverFallsMoreThanTheLimitBehind() {
        let b = AudioJitterBuffer(sampleRate: rate, channels: 2)
        for _ in 0..<200 { b.write(pcm(480)) }   // 2 s arrive at once, after a stall
        let s = b.takeStats()
        XCTAssertGreaterThan(s.skips, 0)
        XCTAssertLessThanOrEqual(s.bufferedFrames, rate * 150 / 1000)
        // skipping ahead blends into where it lands
        let c = AudioJitterBuffer(sampleRate: rate, channels: 2)
        c.write(pcm(c.target)); var all = read(c, 480).left + read(c, 480).left
        for _ in 0..<30 { c.write(pcm(480, -16_384)) }
        all += read(c, 480).left
        XCTAssertEqual(all.last, -0.5); assertNoClicks(all)
        b.write(pcm(rate * 3))   // more than it can hold in one piece
        XCTAssertLessThanOrEqual(b.takeStats().bufferedFrames, rate * 150 / 1000)
    }

    func testAnOutputWithBigBuffersStillPlays() {
        let b = AudioJitterBuffer(sampleRate: rate, channels: 2)
        var played = 0
        for _ in 0..<50 { for _ in 0..<9 { b.write(pcm(480)) }; b.write(pcm(4096 - 9 * 480 + 480)); if read(b, 4096).played { played += 1 } }
        XCTAssertGreaterThan(played, 45)
        XCTAssertLessThanOrEqual(b.takeStats().dries, 1)
    }

    func testWhatPilesUpBeforeTheOutputStartsIsNotKeptAsDelay() {
        let b = AudioJitterBuffer(sampleRate: rate, channels: 2)
        for _ in 0..<13 { b.write(pcm(480)) }   // 130 ms while the engine starts
        XCTAssertTrue(read(b, 480).played)
        XCTAssertEqual(b.takeStats().bufferedFrames, b.target - 480)
    }

    func testCloseFadesOutAndPlaysNothingMore() {
        let b = AudioJitterBuffer(sampleRate: rate, channels: 2)
        b.write(pcm(b.target))
        _ = read(b, 480)
        b.close()
        let last = read(b, 480)
        XCTAssertEqual(last.left[0], 0.5); XCTAssertEqual(last.left[479], 0); assertNoClicks(last.left)
        b.write(pcm(b.target))
        XCTAssertFalse(read(b, 480).played)
    }

    func testReadsWhileWriting() {
        let b = AudioJitterBuffer(sampleRate: rate, channels: 2)
        let sound = pcm(480)
        DispatchQueue.concurrentPerform(iterations: 2) { i in
            for _ in 0..<5000 { if i == 0 { b.write(sound) } else { _ = read(b, 512) } }
        }
        XCTAssertLessThanOrEqual(b.takeStats().bufferedFrames, b.limit)
    }

    // MARK: Engine (inaudible: volume 0)

    func testEngineStartsWithSoundRestartsOnARouteChangeAndRests() throws {
        let p = AudioPlayer(volume: 0, quietAfter: 0.4)
        p.queue.sync { p.setFormat(sampleRate: rate, channels: 2) }
        XCTAssertFalse(p.queue.sync { p.isRunning }, "no sound yet: the output stays free")
        let feed = { (ms: Int) in for _ in 0..<ms / 10 { p.queue.sync { p.play(self.pcm(480)) }; usleep(10_000) } }
        feed(200)
        try XCTSkipUnless(p.queue.sync { p.isRunning }, "this Mac has no audio output")
        // what headphones being plugged in posts; the engine is the one the player made
        let engine = Mirror(reflecting: p).children.first { $0.label == "engine" }?.value as? AVAudioEngine
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: engine)
        feed(200)
        XCTAssertEqual(p.queue.sync { p.starts }, 2)
        XCTAssertTrue(p.queue.sync { p.isRunning })
        XCTAssertLessThanOrEqual(p.queue.sync { p.buffer!.takeStats().bufferedFrames }, rate * 150 / 1000, "the engine is draining it")
        usleep(700_000)
        XCTAssertFalse(p.queue.sync { p.isRunning }, "quiet: the output is let go")
        feed(100)
        XCTAssertTrue(p.queue.sync { p.isRunning }, "sound again")
        p.queue.sync { p.stop() }
        usleep(250_000)
        XCTAssertFalse(p.queue.sync { p.isRunning })
    }

    // MARK: Per-device mute

    @MainActor
    func testMuteIsRememberedPerDevice() {
        let suite = "dev.phonedock.tests.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: suite)!
        defer { d.removePersistentDomain(forName: suite) }
        let a = LiveAudio(defaults: d)
        XCTAssertTrue(a.muted.isEmpty, "sound is on by default")
        a.setMuted(true, "x"); a.setMuted(true, "y"); a.setMuted(false, "x")
        XCTAssertEqual(LiveAudio(defaults: d).muted, ["y"])
    }
}
