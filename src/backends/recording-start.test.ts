import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('android-common startRecording returns the capture start time, before the spawn verification wait', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-rec-android-'));
  const sdk = join(dir, 'sdk');
  const bin = join(sdk, 'platform-tools');
  mkdirSync(bin, { recursive: true });
  const adb = join(bin, 'adb');
  // `adb -s <serial> shell screenrecord ...`: stay alive past the 1.5 s start check, then exit on our own.
  writeFileSync(adb, '#!/bin/sh\nif [ "$3" = "shell" ] && [ "$4" = "screenrecord" ]; then sleep 2; exit 0; fi\nexit 0\n');
  chmodSync(adb, 0o755);
  const prevHome = process.env.ANDROID_HOME;
  const prevRoot = process.env.ANDROID_SDK_ROOT;
  process.env.ANDROID_HOME = sdk;
  delete process.env.ANDROID_SDK_ROOT;
  try {
    const { startRecording } = await import('./android-common.ts');
    const before = Date.now();
    const startedAt = await startRecording('pdtest-serial-rec', join(dir, 'rec.mp4'));
    const after = Date.now();
    assert.equal(typeof startedAt, 'string');
    const ts = Date.parse(startedAt as string);
    assert.ok(ts >= before && ts <= after, `capture timestamp ${startedAt} outside call window`);
    assert.ok(after - ts >= 1200, `returned ${startedAt} ${after - ts} ms before returning; expected the spawn time, not the time after the 1.5 s wait`);
  } finally {
    if (prevHome === undefined) delete process.env.ANDROID_HOME; else process.env.ANDROID_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.ANDROID_SDK_ROOT; else process.env.ANDROID_SDK_ROOT = prevRoot;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ios-device startRecording returns the capture start time, before the 4 s devicectl start wait', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-rec-iosdev-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const xcrun = join(bin, 'xcrun');
  const json = JSON.stringify({
    result: {
      devices: [{
        identifier: 'PDTEST-UDID-REC',
        properties: {
          hardware: { udid: 'PDTEST-UDID-REC', platform: 'iOS', reality: 'physical' },
          deviceProperties: { osVersionNumber: '26.4' },
        },
      }],
    },
  });
  writeFileSync(xcrun, `#!/bin/sh
if [ "$1" = "devicectl" ] && [ "$2" = "list" ] && [ "$3" = "devices" ]; then
  shift 3
  out=""
  while [ $# -gt 0 ]; do
    if [ "$1" = "--json-output" ]; then out="$2"; shift 2; else shift; fi
  done
  printf '%s' '${json}' > "$out"
  exit 0
fi
if [ "$1" = "devicectl" ] && [ "$2" = "device" ] && [ "$3" = "capture" ] && [ "$4" = "screen-record" ]; then sleep 4.2; exit 0; fi
exit 0
`);
  chmodSync(xcrun, 0o755);
  const prevPath = process.env.PATH ?? '';
  const prevHome = process.env.PHONEDOCK_HOME;
  process.env.PATH = `${bin}:${prevPath}`;
  process.env.PHONEDOCK_HOME = mkdtempSync(join(tmpdir(), 'pd-rec-iosdev-home-'));
  try {
    const { backend } = await import('./ios-device.ts');
    const before = Date.now();
    const startedAt = await backend.startRecording!('PDTEST-UDID-REC', join(dir, 'rec.mp4'), { maxSeconds: 30 });
    const after = Date.now();
    assert.equal(typeof startedAt, 'string');
    const ts = Date.parse(startedAt as string);
    assert.ok(ts >= before && ts <= after, `capture timestamp ${startedAt} outside call window`);
    assert.ok(after - ts >= 3500, `returned ${startedAt} ${after - ts} ms before returning; expected the spawn time, not the time after the 4 s wait`);
  } finally {
    process.env.PATH = prevPath;
    if (prevHome === undefined) delete process.env.PHONEDOCK_HOME; else process.env.PHONEDOCK_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
