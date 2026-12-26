import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AUDIO_MSG, AudioFanout, encodeAudioPacket, type AudioSink } from './audio.ts';
import type { AudioPacket } from './types.ts';
import { VideoMessageReader } from './video.ts';

const format: AudioPacket = { type: 'format', sampleRate: 48_000, channels: 2 };
const pcm = (n: number, fill = 1): AudioPacket => ({ type: 'pcm', data: Buffer.alloc(n, fill), at: 1234.5 });
const sink = () => { const got: AudioPacket[] = []; const s: AudioSink & { got: AudioPacket[]; behind: number } = { got, behind: 0, packet: (p) => { got.push(p); }, backlog: () => s.behind }; return s; };

test('wire: format and samples round-trip through the video reader, whatever the chunk sizes', () => {
  const wire = Buffer.concat([encodeAudioPacket(format), encodeAudioPacket(pcm(1920, 7)), encodeAudioPacket(pcm(4, 9))]);
  for (const size of [1, 5, 16, 1000, wire.length]) {
    const r = new VideoMessageReader(); const got = [];
    for (let i = 0; i < wire.length; i += size) got.push(...r.push(wire.subarray(i, i + size)));
    assert.deepEqual(got.map((m) => m.type), [AUDIO_MSG.format, AUDIO_MSG.pcm, AUDIO_MSG.pcm]);
    assert.deepEqual(JSON.parse(got[0].payload.toString()), { sampleRate: 48_000, channels: 2, encoding: 's16le' });
    assert.deepEqual(got[1].payload, Buffer.alloc(1920, 7));
    assert.equal(got[1].tsUs, 1_234_500n);
  }
});

test('fan-out: a listener that joins later gets the format first, then sound from now on', () => {
  const f = new AudioFanout(); const a = sink(), b = sink();
  f.add(a); f.packet(format); f.packet(pcm(4, 1)); f.add(b); f.packet(pcm(4, 2));
  assert.deepEqual(a.got.map((p) => p.type), ['format', 'pcm', 'pcm']);
  assert.deepEqual(b.got, [format, pcm(4, 2)]);
  f.remove(a); f.packet(pcm(4, 3));
  assert.equal(a.got.length, 3);
  assert.equal(f.size, 1);
});

test('fan-out: a listener more than 150 ms behind misses sound; the others don’t, and it hears again once caught up', () => {
  const f = new AudioFanout(); const slow = sink(), ok = sink();
  f.packet(format); f.add(slow); f.add(ok);
  slow.behind = 28_800; f.packet(pcm(4));        // exactly 150 ms of 48 kHz stereo
  slow.behind = 28_801; f.packet(pcm(4)); f.packet(pcm(4));
  slow.behind = 0; f.packet(pcm(4));
  assert.equal(slow.got.length, 1 + 2);
  assert.equal(ok.got.length, 1 + 4);
  assert.equal(f.dropped, 2);
});
