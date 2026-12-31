import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Backend, Device } from '../core/types.ts';
import type { Ctx } from './http.ts';

process.env.PHONEDOCK_HOME = mkdtempSync(join(tmpdir(), 'pd-recording-route-'));
delete process.env.PHONEDOCK_DEVICE_FILTER;   // core.ts reads it on import
const core = await import('./core.ts');
const { router } = await import('./routes.ts');
await import('./routes-extra.ts');

const id = 'fake-recording:pdtest-route';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let captureAt = 0;

const fake = {
  id: 'fake-recording', displayName: 'Fake recording device', platform: 'ios', kind: 'virtual', capabilities: ['record'],
  async available() { return { ok: true }; },
  async listDevices(): Promise<Device[]> {
    return [{ id, backend: 'fake-recording', nativeId: 'pdtest-route', name: 'Fake', platform: 'ios', kind: 'virtual', state: 'running', managed: false,
      capabilities: ['record'], osVersion: 'iOS 26.4', screen: { width: 1170, height: 2532 } }];
  },
  async startRecording() {
    captureAt = Date.now() - 250;
    await sleep(120);
    return new Date(captureAt).toISOString();
  },
  async stopRecording() { return '/tmp/pd-recording-route.mp4'; },
} as unknown as Backend;
core.backends.push(fake);

test('recording/start returns the backend capture start time, not the time after startRecording resolves', async () => {
  const route = router.match('POST', `/v1/devices/${encodeURIComponent(id)}/recording/start`);
  assert.ok(route && route !== 'method');
  try {
    const res = await route.h({ params: route.params, owner: 'cli:test', body: async () => ({ maxSeconds: 30 }), q: () => undefined } as unknown as Ctx) as { ok: boolean; active: boolean; startedAt: string };
    assert.equal(res.ok, true);
    assert.equal(res.active, true);
    assert.equal(res.startedAt, new Date(captureAt).toISOString());
    assert.ok(Date.now() - Date.parse(res.startedAt) >= 200, `startedAt ${res.startedAt} should predate the response by capture offset + backend delay`);
    assert.equal(core.recordings.get(id)?.startedAt, res.startedAt);
  } finally {
    const rec = core.recordings.get(id);
    if (rec?.timer) clearTimeout(rec.timer);
    core.recordings.delete(id);
  }
});
