// The Android side of live audio, against a fake adb: the helper's output, errors, and that nothing is left running.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AudioPacket, PhoneDockError } from '../core/types.ts';

const root = mkdtempSync(join(tmpdir(), 'pd-audio-'));
const log = join(root, 'log');
mkdirSync(join(root, 'platform-tools'));
// The serial says how the phone behaves.
writeFileSync(join(root, 'platform-tools', 'adb'), `#!/usr/bin/env node
const [, serial, verb, cmd = ''] = process.argv.slice(2);
if (verb !== 'shell') process.exit(0);
if (cmd.startsWith('[ -s')) { console.log('__PRESENT__'); process.exit(0); }
if (!cmd.includes('Helper audio')) process.exit(0);
require('node:fs').appendFileSync(${JSON.stringify(log)}, serial + ' ' + process.pid + '\\n');
if (serial === 'old') { console.log('PDERR needs Android 11 or later'); process.exit(3); }
if (serial === 'locked') { console.log('PDERR java.lang.IllegalStateException: phone locked'); process.exit(1); }
if (serial === 'wiped') { console.error('ClassNotFoundException'); process.exit(1); }
process.stdout.write('WARNING: linker: something\\nPDAUDIO 48000 2\\n');
const t = setInterval(() => process.stdout.write(Buffer.alloc(1919, 5)), 5);
if (serial === 'drops') setTimeout(() => { console.error('AudioRecord.read: -6'); process.exit(1); }, 60);
process.stdin.on('end', () => process.exit(0)).resume();
`);
chmodSync(join(root, 'platform-tools', 'adb'), 0o755);
process.env.ANDROID_HOME = root; process.env.ANDROID_SDK_ROOT = root;
const { adbAudioStream, audioCommand, HelperAudioParser } = await import('./android-audio.ts');
const { capsForApi } = await import('./android-common.ts');
after(() => rmSync(root, { recursive: true, force: true }));

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pids = (serial: string) => { try { return readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith(serial + ' ')).map((l) => Number(l.split(' ')[1])); } catch { return []; } };
const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(f()); };
const listen = (serial: string) => {
  const got: AudioPacket[] = []; const ends: (PhoneDockError | undefined)[] = [];
  const s = adbAudioStream(serial);
  s.onPacket((p) => got.push(p)); s.onEnd((e) => ends.push(e as PhoneDockError | undefined));
  return { s, got, ends };
};

test('parser: skips stray lines, and gives whole frames whatever the chunk sizes', () => {
  const pcm = Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 251));
  const out = Buffer.concat([Buffer.from('WARNING: linker\nPDAUDIO 48000 2\n'), pcm]);
  for (const size of [1, 3, 7, 1000, out.length]) {
    const p = new HelperAudioParser(); const got: AudioPacket[] = [];
    for (let i = 0; i < out.length; i += size) got.push(...p.push(out.subarray(i, i + size)));
    assert.deepEqual(got[0], { type: 'format', sampleRate: 48_000, channels: 2 });
    const data = got.slice(1).map((x) => (x as { data: Buffer }).data);
    assert.ok(data.every((d) => d.length % 4 === 0), `chunks of ${size}`);
    assert.deepEqual(Buffer.concat(data), pcm);
  }
  const e = new HelperAudioParser();
  assert.deepEqual(e.push(Buffer.from('PDERR no\n')), []);
  assert.equal(e.error, 'no');
});

test('the capture volume is raised only while Android has none saved for it', () => {
  assert.match(audioCommand('/x.dex'), /settings get system volume_music_remote_submix <\/dev\/null 2>\/dev\/null\)" = null \] && raise=raise; CLASSPATH=\/x\.dex exec app_process .* audio \$raise$/);
});

test('sound flows until stop(), which leaves no adb behind and reports no error', { timeout: 20_000 }, async () => {
  const l = listen('ok');
  await until(() => l.got.length > 5);
  const [pid] = pids('ok');
  assert.ok(alive(pid));
  l.s.stop(); l.s.stop();
  const n = l.got.length;
  await until(() => !alive(pid));
  assert.equal(l.got.length, n, 'nothing after stop()');
  assert.deepEqual(l.ends, [undefined]);
});

test('stop() before the capture has started starts none', { timeout: 20_000 }, async () => {
  const l = listen('early');
  l.s.stop();
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(pids('early'), []);
  assert.deepEqual(l.ends, [undefined]);
});

test('Android 10, a refusal, a helper that never ran and one that stopped each end it once, with the reason', { timeout: 20_000 }, async () => {
  for (const [serial, code, detail] of [['old', 'audio_unsupported', undefined], ['locked', 'audio_failed', /phone locked/], ['wiped', 'audio_failed', /ClassNotFound/], ['drops', 'audio_failed', /read: -6/]] as const) {
    const l = listen(serial);
    await until(() => l.ends.length > 0);
    assert.equal(l.ends.length, 1);
    assert.equal(l.ends[0]?.code, code, serial);
    if (detail) assert.match(l.ends[0]!.detail ?? '', detail);
  }
});

test('capability: Android 10 and older don’t list audio; an unknown version does', () => {
  assert.deepEqual(capsForApi(['tap', 'audio'], 29), ['tap']);
  assert.deepEqual(capsForApi(['tap', 'audio'], 30), ['tap', 'audio']);
  assert.deepEqual(capsForApi(['tap', 'audio'], undefined), ['tap', 'audio']);
});
