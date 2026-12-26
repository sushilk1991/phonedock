// Live audio plumbing shared by the backends and the daemon: fan-out to listeners, and the wire format of
// `GET /v1/devices/:id/audio` (docs/API.md "Live audio"). It is PCM all the way: 1.5 Mbit/s is nothing over USB or
// localhost, and a codec would only add delay and a dependency.
import type { AudioPacket } from './types.ts';
import { videoHeader } from './video.ts';

/** A listener further behind than this misses sound instead of hearing it late. */
export const AUDIO_MAX_LAG_MS = 150;

export interface AudioSink {
  packet(p: AudioPacket): void;
  /** Bytes queued for it and not yet sent (an HTTP response's writableLength). Absent: never behind. */
  backlog?(): number;
}

/** Sends one source's packets to many listeners. */
export class AudioFanout {
  dropped = 0;
  private format: Extract<AudioPacket, { type: 'format' }> | undefined;
  private sinks = new Set<AudioSink>();

  get size(): number { return this.sinks.size; }
  add(s: AudioSink): void { this.sinks.add(s); if (this.format) s.packet(this.format); }
  remove(s: AudioSink): boolean { return this.sinks.delete(s); }

  packet(p: AudioPacket): void {
    if (p.type === 'format') this.format = p;
    const f = this.format;
    if (!f) return;
    const max = (f.sampleRate * f.channels * 2 * AUDIO_MAX_LAG_MS) / 1000;
    for (const s of [...this.sinks]) {
      if (p.type === 'pcm' && (s.backlog?.() ?? 0) > max) { this.dropped++; continue; }
      s.packet(p);
    }
  }
}

// ── wire format (GET /v1/devices/:id/audio) ─────────────────────────────────────
// The same 16-byte header as live video (core/video.ts), so one reader takes both, with these types:
//   1 format  JSON { sampleRate, channels, encoding: 's16le' }      4 state   JSON, only { state: 'error', code, message }
//   3 pcm     interleaved samples                                   6 ping    empty, now
export const AUDIO_CONTENT_TYPE = 'application/vnd.phonedock.audio';
export const AUDIO_MSG = { format: 1, pcm: 3, state: 4, ping: 6 } as const;

export function audioMessage(type: number, payload: Buffer | object, atMs = Date.now()): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
  return Buffer.concat([videoHeader(type, 0, body.length, atMs), body]);
}
export function encodeAudioPacket(p: AudioPacket): Buffer {
  return p.type === 'pcm' ? audioMessage(AUDIO_MSG.pcm, p.data, p.at)
    : audioMessage(AUDIO_MSG.format, { sampleRate: p.sampleRate, channels: p.channels, encoding: 's16le' });
}
