// GET /v1/devices/:id/audio over real HTTP against a fake backend: sharing, the end of the capture, errors, idle sleep.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PhoneDockError, type AudioPacket, type Backend } from '../core/types.ts';
import { VideoMessageReader, type VideoMessage } from '../core/video.ts';
import type { Ctx } from './http.ts';

process.env.PHONEDOCK_HOME = mkdtempSync(join(tmpdir(), 'pd-audio-route-'));
delete process.env.PHONEDOCK_DEVICE_FILTER;
const core = await import('./core.ts');
const { router } = await import('./routes.ts');
const { classifyRequest, keepAwakeReasons } = await import('./idle-sleep.ts');

interface Source { send(p: AudioPacket): void; fail(e: Error): void; stopped: number }
const sources: Source[] = []; const windows: unknown[] = [];
const base = {
  displayName: 'Fake', platform: 'android', kind: 'virtual', available: async () => ({ ok: true }), listDevices: async () => [],
  screenshot: async () => Buffer.alloc(0), tap: async () => {}, swipe: async () => {}, type: async () => {}, key: async () => {},
};
core.backends.push({
  ...base, id: 'fake-audio', capabilities: ['audio', 'window'],
  audio() {
    const s: Source = { send: () => {}, fail: () => {}, stopped: 0 };
    sources.push(s);
    return { onPacket: (cb: Source['send']) => { s.send = cb; }, onEnd: (cb: Source['fail']) => { s.fail = cb; }, stop: () => { s.stopped++; } };
  },
  async openWindow(_: string, o: unknown) { windows.push(o); },
} as unknown as Backend, { ...base, id: 'fake-mute', capabilities: [] } as unknown as Backend);
const ID = 'fake-audio:pdtest-a';

const server = createServer((req, res) => {
  const m = router.match('GET', new URL(req.url!, 'http://x').pathname);
  if (!m || m === 'method') { res.writeHead(404).end(); return; }
  Promise.resolve(m.h({ params: m.params, owner: undefined, req, res, q: () => undefined } as unknown as Ctx)).catch((e: PhoneDockError) => { res.writeHead(e.status).end(e.code); });
});
await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
after(() => { server.closeAllConnections(); server.close(); });

async function listen(id = ID) {
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/devices/${encodeURIComponent(id)}/audio`, { signal: ac.signal });
  const got: VideoMessage[] = []; const reader = new VideoMessageReader(); let ended = false;
  const done = (async () => { try { for await (const c of res.body!) got.push(...reader.push(Buffer.from(c as Uint8Array))); } catch { /* left */ } ended = true; })();
  return { res, got, done, leave: () => ac.abort(), ended: () => ended };
}
const until = async (f: () => boolean, what: string) => { for (let i = 0; i < 300 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(f(), what); };
const format: AudioPacket = { type: 'format', sampleRate: 48_000, channels: 2 };
const sound = (): AudioPacket => ({ type: 'pcm', data: Buffer.alloc(1920, 3), at: Date.now() });

test('one capture for every listener, stopped the moment the last one leaves; the next listener starts a new one', { timeout: 20_000 }, async () => {
  const a = await listen(), b = await listen();
  assert.equal(a.res.headers.get('content-type'), 'application/vnd.phonedock.audio');
  assert.equal(sources.length, 1);
  sources[0].send(format); sources[0].send(sound());
  await until(() => a.got.length === 2 && b.got.length === 2, 'both hear it');
  assert.deepEqual(a.got.map((m) => m.type), [1, 3]);
  a.leave();
  await until(() => core.streamStats().some((s) => s.kind === 'audio' && s.viewers === 1), 'one left');
  assert.equal(sources[0].stopped, 0);
  b.leave();
  await until(() => sources[0].stopped === 1, 'stopped');
  assert.ok(!core.hasListener(ID));
  const c = await listen();
  assert.equal(sources.length, 2);
  c.leave();
  await until(() => sources[1].stopped === 1, 'stopped again');
});

test('idle sleep: only sound someone hears keeps a phone awake, not a connected listener; listening isn’t use', { timeout: 20_000 }, async () => {
  assert.equal(classifyRequest('GET', '/v1/devices/:id/audio'), 'observe');
  const a = await listen(); const s = sources.at(-1)!;
  s.send(format);
  assert.deepEqual(keepAwakeReasons(ID), []);
  s.send(sound());
  assert.deepEqual(keepAwakeReasons(ID), ['someone is listening to it']);
  assert.equal(core.listenedTo(ID, Date.now() + 6000), false, 'the music stopped');
  await until(() => a.got.some((m) => m.type === 6), 'a ping while it is quiet');
  a.leave();
  await until(() => s.stopped === 1, 'stopped');
  assert.deepEqual(keepAwakeReasons(ID), []);
});

test('a source that fails tells its listeners why and closes; the device going away closes them too', { timeout: 20_000 }, async () => {
  const a = await listen();
  sources.at(-1)!.fail(new PhoneDockError('Sound needs Android 11 or later', 'audio_unsupported', 501));
  await a.done;
  assert.deepEqual(JSON.parse(a.got.at(-1)!.payload.toString()), { state: 'error', code: 'audio_unsupported', message: 'Sound needs Android 11 or later' });
  assert.ok(!core.hasListener(ID));
  const b = await listen();
  core.stopStreamsFor(ID);
  await b.done;
  assert.equal(sources.at(-1)!.stopped, 1);
});

test('a request queued behind another on the same connection lets go of the capture too', { timeout: 20_000 }, async () => {
  const n = sources.length;
  const sock = connect((server.address() as AddressInfo).port, '127.0.0.1');
  const get = `GET /v1/devices/${encodeURIComponent(ID)}/audio HTTP/1.1\r\nHost: x\r\n\r\n`;
  sock.write(get + get);
  await until(() => core.streamStats().some((s) => s.kind === 'audio' && s.viewers === 2), 'both listen');
  sock.destroy();
  await until(() => sources[n].stopped === 1, 'stopped');
  assert.ok(!core.hasListener(ID));
});

test('a backend without audio answers 501', async () => {
  const r = await listen('fake-mute:x');
  assert.equal(r.res.status, 501);
});
