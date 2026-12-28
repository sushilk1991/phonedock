// GET /v1/devices/:id/stream over real HTTP against a fake backend that, like the real ones, sends a picture only when
// the screen changes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Backend } from '../core/types.ts';
import type { Ctx } from './http.ts';

process.env.PHONEDOCK_HOME = mkdtempSync(join(tmpdir(), 'pd-stream-route-'));
delete process.env.PHONEDOCK_DEVICE_FILTER;
const core = await import('./core.ts');
const { router } = await import('./routes.ts');

let send: ((j: Buffer) => void) | undefined;
core.backends.push({
  id: 'fake-stream', displayName: 'Fake', platform: 'ios', kind: 'virtual', capabilities: ['stream'], available: async () => ({ ok: true }), listDevices: async () => [],
  stream: () => ({ onFrame: (cb: (j: Buffer) => void) => { send = cb; }, onEnd: () => {}, stop: () => {} }),
} as unknown as Backend);

const server = createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  const m = router.match('GET', u.pathname);
  if (!m || m === 'method') { res.writeHead(404).end(); return; }
  void m.h({ params: m.params, owner: undefined, req, res, q: (k: string) => u.searchParams.get(k) ?? undefined } as unknown as Ctx);
});
await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
after(() => { server.closeAllConnections(); server.close(); core.stopStreamsFor('fake-stream:pdtest-s'); });

test('the last picture of a movement arrives, whole, though it came sooner than fps allows', { timeout: 10_000 }, async () => {
  const ac = new AbortController(); let got = '';
  const done = (async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/devices/fake-stream:pdtest-s/stream?fps=5`, { signal: ac.signal });
      for await (const c of res.body!) got += Buffer.from(c as Uint8Array).toString('latin1');
    } catch { /* left */ }
  })();
  while (!send) await new Promise((r) => setTimeout(r, 5));
  for (const p of ['one', 'two', 'three']) send(Buffer.from(p));
  await new Promise((r) => setTimeout(r, 500));
  // each part closed by the next boundary, so a browser shows it without waiting for another picture
  assert.deepEqual(got.split('--frame\r\n').slice(1).filter(Boolean).map((p) => p.split('\r\n\r\n')[1].trim()), ['one', 'three']);
  assert.ok(got.endsWith('--frame\r\n'));
  ac.abort(); await done;
});
