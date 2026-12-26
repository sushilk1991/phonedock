// Live sound of an Android device (Backend.audio → GET /v1/devices/:id/audio): the on-device helper records what
// Android would play (REMOTE_SUBMIX, as scrcpy does; Helper.java `audio`) and writes it to its stdout as PCM.
//  - Needs Android 11: the first whose shell user may. It works in an emulator started with `-no-audio` too: the submix
//    is inside Android and never reaches the emulator's sound card.
//  - The phone's own speaker is silent while this runs, and plays again the moment it stops.
//  - The helper exits when its stdin closes, which happens however this side goes away: stop(), a killed daemon, an
//    unplugged cable.
import { spawn, type ChildProcess } from 'node:child_process';
import { toolEnv } from '../core/paths.ts';
import { PhoneDockError, type AudioPacket, type AudioStream } from '../core/types.ts';
import { adbPath } from './android-common.ts';
import { ensureHelper, forgetInstall, helperEnabled } from './android-helper.ts';
import { resolveSerial, type SerialRef } from './android-video.ts';

const START_TIMEOUT_MS = 15_000;

/** The helper's command line. The submix's own media volume is raised once per device: while Android has no value saved
 *  for it (after that it is the user's: the volume keys change it while they listen). */
export const audioCommand = (dex: string): string =>
  `[ "$(settings get system volume_music_remote_submix </dev/null 2>/dev/null)" = null ] && raise=raise; `
  + `CLASSPATH=${dex} exec app_process /system/bin dev.phonedock.Helper audio $raise`;

/** Incremental parser for the helper's stdout: "PDAUDIO <rate> <channels>\n" then PCM, or "PDERR <message>\n". Lines
 *  before either (a linker warning) are skipped. Samples come out in whole frames, whatever the chunk sizes. */
export class HelperAudioParser {
  error: string | undefined;
  private buf: Buffer = Buffer.alloc(0);
  private frame = 0;   // bytes per frame, once the header is in
  push(chunk: Buffer, at = Date.now()): AudioPacket[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: AudioPacket[] = [];
    while (!this.frame) {
      const nl = this.buf.indexOf(10);
      if (nl < 0) return out;
      const line = this.buf.subarray(0, nl).toString('utf8').trim();
      this.buf = this.buf.subarray(nl + 1);
      const h = /^PDAUDIO (\d+) (\d+)$/.exec(line);
      if (h) { this.frame = Number(h[2]) * 2; out.push({ type: 'format', sampleRate: Number(h[1]), channels: Number(h[2]) }); }
      else if (line.startsWith('PDERR ')) this.error = line.slice(6);
    }
    const n = this.buf.length - (this.buf.length % this.frame);
    if (n) { out.push({ type: 'pcm', data: this.buf.subarray(0, n), at }); this.buf = this.buf.subarray(n); }
    return out;
  }
}

export const audioUnsupported = () => new PhoneDockError('Sound needs Android 11 or later', 'audio_unsupported', 501,
  ['Older Android versions don’t let a computer record what the phone plays.']);
const audioFailed = (detail: string) => new PhoneDockError('Couldn’t get the phone’s sound', 'audio_failed', 502,
  ['Check that the phone is connected and unlocked, then try again.'], detail.slice(0, 400));

const children = new Set<ChildProcess>();
process.once('exit', () => { for (const c of children) c.kill('SIGKILL'); });

/** Backend.audio. */
export function adbAudioStream(serial: SerialRef): AudioStream {
  const cbs: ((p: AudioPacket) => void)[] = []; const endCbs: ((e?: Error) => void)[] = [];
  let ended = false; let child: ChildProcess | undefined; let timer: NodeJS.Timeout | undefined;
  const end = (e?: Error) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    child?.kill('SIGKILL');
    for (const cb of endCbs) cb(e);
  };
  const start = async () => {
    if (!helperEnabled()) throw new PhoneDockError('Sound needs PhoneDock’s Android helper, which is turned off', 'not_supported', 501,
      ['Unset PHONEDOCK_ANDROID_HELPER (or set it to 1) and restart the PhoneDock service.']);
    const s = await resolveSerial(serial);
    const dex = await ensureHelper(s);
    if (ended) return;
    const c = spawn(adbPath(), ['-s', s, 'shell', audioCommand(dex)], { env: toolEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    child = c;
    children.add(c);
    const parser = new HelperAudioParser();
    let started = false; let stderr = '';
    timer = setTimeout(() => end(audioFailed('the helper sent nothing in time')), START_TIMEOUT_MS);
    c.stdin.on('error', () => { /* EPIPE after exit */ });
    c.stderr.on('data', (d: Buffer) => { if (stderr.length < 2000) stderr += d.toString(); });
    c.stdout.on('data', (d: Buffer) => {
      if (ended) return;
      for (const p of parser.push(d)) {
        if (!started) { started = true; clearTimeout(timer); }
        for (const cb of cbs) cb(p);
      }
    });
    c.on('error', (e) => { children.delete(c); end(audioFailed(e.message)); });
    c.on('close', (code) => {
      children.delete(c);
      if (ended) return;
      if (code === 3) { end(audioUnsupported()); return; }
      if (!started && !parser.error) forgetInstall(s);   // it never ran: the data partition may have been wiped
      end(audioFailed(parser.error ?? (stderr.trim() || `the helper exited (${code})`)));
    });
  };
  start().catch((e: Error) => end(e));
  return { onPacket: (cb) => { cbs.push(cb); }, onEnd: (cb) => { endCbs.push(cb); }, stop: () => end() };
}
