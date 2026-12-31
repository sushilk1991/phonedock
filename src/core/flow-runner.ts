// Run flows (src/core/flow.ts) against a device through the SDK client: `phonedock test`, the MCP run_flow tool.
// Every element step waits for its element (default 10 s) and every action is followed by a short idle settle, so a
// flow doesn't depend on timing. A failed step fails the flow (unless `optional: true`); the runner then saves a
// screenshot, the UI tree and recent logs into the artifacts folder, and the message names what was expected and
// what was on screen instead ("Screen now: …").
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PhoneDockClient } from '../sdk/client.ts';
import type { AppInfo, Device, ElementMatch, RunAppProvenance, RunRecord } from './types.ts';
import {
  FlowError, compareVersions, describeSelector, describeStep, flowSourceSha256, interpolateStep, osVersionNumber, parseFlow,
  type Flow, type Point, type Selector, type Step,
} from './flow.ts';
import { compareImages, type ImageComparisonOptions } from './image-comparison.ts';
import { redactText, redactValue, writeFlowReport, writeSuiteReport } from './flow-report.ts';
import { launchSecretValues, redactLaunchStep } from './launch-options.ts';
import {
  newRunId, publicFlowPath, readGitProvenance, RUN_SCHEMA_VERSION, sha256Hex, writeRunRecord,
} from './run-store.ts';

/** The part of PhoneDockClient the runner uses (tests pass a fake). */
export type FlowClient = Pick<PhoneDockClient, 'owner' | 'device' | 'lease' | 'releaseLease' | 'launch' | 'terminate' | 'openUrl' | 'setAppearance'
  | 'setSettings' | 'rotate' | 'systemGesture' | 'handleAlert' | 'find' | 'waitFor' | 'fill' | 'tap' | 'longPress' | 'doubleTap' | 'swipe' | 'swipeDirection'
  | 'type' | 'key' | 'goBack' | 'hideKeyboard' | 'scrollTo' | 'screenshot' | 'uiText' | 'ui' | 'logs'>
  & Partial<Pick<PhoneDockClient, 'apps' | 'appInfo' | 'saveRun' | 'startRecording' | 'stopRecording'>>;

export type StepStatus = 'pass' | 'fail' | 'warn' | 'skip';
export interface StepResult {
  index: number; step: Step; description: string; status: StepStatus; ms: number; message?: string;
  beforeScreenshot?: string; screenshot?: string; actionPoint?: { x: number; y: number };
}
export interface VideoMark {
  name: string;
  /** Exact elapsed seconds from the recording start (or flow start when no video is recording). */
  atSeconds: number;
  /** Exact elapsed milliseconds from the recording start (or flow start when no video is recording). */
  atMs: number;
  /** 1-based flow step index of the `mark:` step. */
  stepIndex: number;
  /** ISO 8601 wall-clock time when the mark was recorded. */
  wallTime: string;
  /** Flow that recorded the mark; set when a sidecar merges marks from several flows sharing one video. */
  flowName?: string;
}
export interface FlowVideo {
  /** True when a video recording was active (runner-started or supplied via recordingStartedAt). */
  recording: boolean;
  /** Recording start (or flow start without a recording), ISO 8601. */
  startedAt: string;
  /** Saved MP4 path, when known. */
  path?: string;
  /** `<video>.marks.json` sidecar path, when written. */
  marksFile?: string;
  durationSec?: number;
  sizeBytes?: number;
  warning?: string;
}
export interface VideoMarksFile {
  schemaVersion: 1;
  video: { path: string; startedAt: string; durationSec?: number; sizeBytes?: number; warning?: string };
  flow: { name: string; file?: string; startedAt: string };
  /** All flows whose marks are in this sidecar (present when more than one flow shares the video). */
  flows?: { name: string; file?: string; startedAt: string }[];
  marks: VideoMark[];
}
export interface FlowResult {
  name: string; file?: string; status: 'pass' | 'fail' | 'skip';
  /** Why it failed / was skipped (one paragraph: what was expected, what was on screen). */
  message?: string;
  steps: StepResult[]; ms: number; attempts: number; startedAt: string;
  artifacts?: string; device?: string; report?: string;
  /** Video marks recorded by `mark:` steps, relative to recording start (or flow start without a recording). */
  marks?: VideoMark[];
  /** Video metadata for the run (recording path/start, sidecar path and duration when available). */
  video?: FlowVideo;
  /** Recorded run manifest ID (schemaVersion: 1 under stateDir('runs')). */
  runId?: string;
}
export interface RunOptions {
  deviceId: string;
  /** How often the run renews its lease (ms; default a third of the lease). Tests make it short. */
  leaseRenewMs?: number;
  /** Default wait for elements and assertions (ms; default 10000, iOS 15000). A step's `timeout:` overrides it. */
  timeoutMs?: number;
  /** Run a failed flow again up to this many times (default 0). */
  retries?: number;
  /** Where failure artifacts and screenshots go (created when needed). */
  artifactsDir: string;
  /** Extra / overriding variables for `${VAR}` (on top of the process environment and the flow's `env:`). */
  env?: Record<string, string | undefined>;
  /** Only run flows for this platform (flows without `platform:` run everywhere). */
  platform?: 'android' | 'ios';
  /** Progress lines (PASS/FAIL per step). */
  log?: (line: string) => void;
  /** Optional image engine override. Default: shared full-resolution color comparison (requires ffmpeg). */
  compareImages?: (a: Buffer, b: Buffer, options?: ImageComparisonOptions) => Promise<number>;
  /** Approved baseline directory (default cwd), independent of artifactsDir. Symlink escapes are refused. */
  baselineRoot?: string;
  /** compare fails for missing baselines; record creates missing files; update explicitly replaces them. */
  baselineMode?: 'compare' | 'record' | 'update';
  /** Capture before/after images for every action (default false: avoids observation latency). Original pixels. */
  captureSteps?: boolean;
  /** Idle settle after each action step (default true; tests turn it off). */
  settle?: boolean;
  /** Exact raw flow bytes/text loaded for execution, used to hash flow provenance before secret interpolation. */
  rawSource?: string | Buffer;
  /** Skip persisting the run record to the daemon/local store (default false). */
  recordRun?: boolean;
  /** Optional local runs directory override when FlowClient has no saveRun() (primarily for unit tests). */
  runsDir?: string;
  /** Record the flow's screen to an MP4 (default false). Uses startRecording/stopRecording on the client. */
  recordVideo?: boolean;
  /** Maximum recording length in seconds when recordVideo is true (default the daemon's 300). */
  recordMaxSeconds?: number;
  /** Start time of an already-running recording (ISO string or epoch ms); marks are measured from it. */
  recordingStartedAt?: string | number;
  /** Path of the saved MP4 for an already-running recording (or to attach marks to). */
  videoPath?: string;
  signal?: AbortSignal;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const secs = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
/** A timeout for people: "500 ms", "10 s", "2.5 s". */
const dur = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${+(ms / 1000).toFixed(1)} s`);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'flow';
/** A path to show: relative to the current folder when it is inside it, absolute otherwise. */
export const displayPath = (p: string) => { const r = relative(process.cwd(), p); return r && !r.startsWith('..') ? r : resolve(p); };
const errInfo = (e: unknown) => e as { message?: string; code?: string; detail?: string; hints?: string[]; status?: number };
const FLOW_FILE = /\.(ya?ml|json)$/i;
interface ActiveVideo {
  path?: string; startedAt: string; startedAtMs: number; recording: boolean; owned: boolean; stopped?: boolean;
  durationSec?: number; sizeBytes?: number; warning?: string;
}
function parseTimeMs(v: string | number | undefined): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim()) { const ms = Date.parse(v); return Number.isFinite(ms) ? ms : undefined; }
  return undefined;
}

/** Expand files and directories (recursively: *.yaml, *.yml, *.json; Maestro exports *.maestro.yaml skipped), sorted. */
export function collectFlowFiles(paths: string[]): string[] {
  const out: string[] = [];
  const walk = (p: string, explicit: boolean) => {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const n of readdirSync(p).sort()) {
        if (n.startsWith('.') || n === 'node_modules') continue;
        const f = join(p, n);
        if (statSync(f).isDirectory()) walk(f, false);
        else if (FLOW_FILE.test(n) && !/\.maestro\.ya?ml$/i.test(n)) out.push(f);
      }
    } else if (explicit || FLOW_FILE.test(p)) out.push(p);
  };
  for (const p of paths) {
    if (!existsSync(p)) throw new FlowError(`${p}: no such file or directory`);
    walk(p, true);
  }
  return [...new Set(out.map((f) => resolve(f)))];
}

/** `Screen now: …` from a PhoneDock error (wait_timeout detail, not_found hints), if it has one. */
export function screenNow(e: unknown): string | undefined {
  const x = errInfo(e);
  const all = [x.detail, ...(x.hints ?? []), x.message].filter(Boolean).join('\n');
  return /Screen now(?: \([^)]*\))?: (.*)/.exec(all)?.[1]?.trim();
}
function hiddenNote(e: unknown): string | undefined {
  return /(\d+ match\(es\) exist but are not visible[^\n]*)/.exec(errInfo(e).detail ?? '')?.[1];
}

class StepFailure extends Error {
  constructor(message: string) { super(message); this.name = 'StepFailure'; }
}
const findQuery = (s: Selector) => ({ text: s.text, id: s.id, type: s.type, match: s.match });
const tapSel = (s: Selector) => {
  const o: Record<string, unknown> = {};
  for (const k of ['text', 'id', 'type', 'match', 'index'] as const) if (s[k] !== undefined && !(k === 'match' && s[k] === 'contains')) o[k] = s[k];
  return o;
};

/** Resolve through existing ancestors too: a missing target underneath an escaping directory symlink is unsafe. */
function baselinePath(path: string, flowFile: string | undefined, approvedRoot = process.cwd()): string {
  const root = realpathSync(resolve(approvedRoot));
  if (!statSync(root).isDirectory()) throw new StepFailure('The approved baseline root must be a directory');
  const target = resolve(flowFile ? dirname(flowFile) : process.cwd(), path);
  let existing = target; const tail: string[] = [];
  const hasEntry = (p: string) => { try { lstatSync(p); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; } };
  while (!hasEntry(existing)) { const parent = dirname(existing); if (parent === existing) throw new StepFailure('The baseline path has no accessible parent'); tail.unshift(basename(existing)); existing = parent; }
  let resolved: string;
  try { resolved = resolve(realpathSync(existing), ...tail); }
  catch { throw new StepFailure('The baseline path contains an unresolved symlink or inaccessible parent'); }
  const rel = relative(root, resolved);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new StepFailure(`Baseline path is outside the approved root ${root}`);
  return resolved;
}

function collectFlowSecrets(flowIn: Flow, env: Record<string, string | undefined>): string[] {
  const secrets: string[] = [];
  for (const s of flowIn.steps) {
    if ((s.kind === 'fill' || s.kind === 'type') && s.secret) {
      try { const resolved = interpolateStep(s, env); if (resolved.kind === 'fill') secrets.push(resolved.value); else if (resolved.kind === 'type') secrets.push(resolved.text); } catch { /* interpolation is reported by attemptFlow */ }
    } else if (s.kind === 'launch' && (s.arguments || s.env)) {
      secrets.push(...launchSecretValues({ args: s.arguments, env: s.env }));
      try { const resolved = interpolateStep(s, env); if (resolved.kind === 'launch') secrets.push(...launchSecretValues({ args: resolved.arguments, env: resolved.env })); } catch { /* interpolation is reported by attemptFlow */ }
    }
  }
  return secrets;
}

/** One flow on one device. */
export async function runFlow(c: FlowClient, flowIn: Flow, o: RunOptions): Promise<FlowResult> {
  const env = { ...flowIn.env, ...process.env, ...(o.env ?? {}) };
  const secrets = collectFlowSecrets(flowIn, env);
  const log = (line: string) => o.log?.(redactText(line, secrets));
  const retries = Math.max(0, Math.floor(o.retries ?? 0));
  let res: FlowResult | undefined;
  let lastDevice: Device | undefined;
  let lastApp: RunAppProvenance | undefined;
  let lastTargetAppId: string | undefined;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    const out = await attemptFlow(c, flowIn, { ...o, log }, attempt, retries + 1, secrets);
    res = out.result;
    if (out.device) lastDevice = out.device;
    if (out.app) lastApp = out.app;
    if (out.targetAppId) lastTargetAppId = out.targetAppId;
    res.attempts = attempt;
    if (res.status !== 'fail' || o.signal?.aborted) break;
    if (attempt <= retries) log(`  retrying (${attempt}/${retries})…`);
  }
  if (!res!.report) {
    const dir = join(o.artifactsDir, slug(flowIn.name));
    res!.artifacts ??= dir;
    res!.report = writeFlowReport(join(dir, 'report.html'), [res!], secrets);
  }
  const safeRes = redactFlowResult(res!, secrets);
  if (o.recordRun !== false) {
    const runId = await persistRunRecord(c, flowIn, safeRes, lastDevice, o, secrets, env, lastApp, lastTargetAppId);
    if (runId) safeRes.runId = runId;
  }
  return safeRes;
}

/** Redact free-text fields (including display names) in FlowResult without corrupting status enums, timestamps, or file paths. */
function redactFlowResult(res: FlowResult, secrets: readonly string[]): FlowResult {
  if (!secrets.length) return res;
  return {
    ...res,
    name: redactText(res.name, secrets),
    ...(res.device !== undefined ? { device: redactText(res.device, secrets) } : {}),
    ...(res.message !== undefined ? { message: redactText(res.message, secrets) } : {}),
    ...(res.marks ? { marks: res.marks.map((m) => ({ ...m, name: redactText(m.name, secrets) })) } : {}),
    ...(res.video ? { video: { ...res.video, ...(res.video.warning ? { warning: redactText(res.video.warning, secrets) } : {}) } } : {}),
    steps: res.steps.map((s) => {
      const { kind, ...rest } = s.step;
      return {
        ...s,
        step: { ...redactValue(rest, secrets), kind } as Step,
        description: redactText(s.description, secrets),
        ...(s.message !== undefined ? { message: redactText(s.message, secrets) } : {}),
      };
    }),
  };
}

/** Redact free-text content (display names, messages, step descriptions and notes) in RunRecord.
 *  Never redacts ids, enums, platform, backend, version, build, timestamps, or hashes. */
function redactRunRecord(record: RunRecord, secrets: readonly string[]): RunRecord {
  if (!secrets.length) return record;
  return {
    ...record,
    ...(record.message !== undefined ? { message: redactText(record.message, secrets) } : {}),
    flow: {
      ...record.flow,
      name: redactText(record.flow.name, secrets),
    },
    device: {
      ...record.device,
      name: redactText(record.device.name, secrets),
    },
    app: {
      ...record.app,
      name: redactText(record.app.name, secrets),
    },
    steps: record.steps.map((s) => ({
      ...s,
      description: redactText(s.description, secrets),
      ...(s.message !== undefined ? { message: redactText(s.message, secrets) } : {}),
    })),
  };
}

async function resolveAppProvenance(c: FlowClient, device: Device | undefined, appId: string | undefined): Promise<RunAppProvenance> {
  if (!appId) return { id: 'unknown', name: 'unknown', version: 'unknown', build: 'unknown' };
  let info: AppInfo | null | undefined;
  if (device && device.state === 'running') {
    if (c.appInfo) {
      info = await c.appInfo(device.id, appId).catch(() => undefined);
    }
    if (!info && c.apps) {
      const list = await c.apps(device.id, { system: true }).catch(() => undefined);
      info = list?.find((a) => a.id === appId) ?? undefined;
    }
  }
  return {
    id: appId,
    name: info?.name?.trim() || 'unknown',
    version: info?.version?.trim() || 'unknown',
    build: info?.build?.trim() || 'unknown',
  };
}

function fallbackTargetAppId(flowIn: Flow, env: Record<string, string | undefined>): string | undefined {
  const launch = flowIn.steps.find((s): s is Extract<Step, { kind: 'launch' }> => s.kind === 'launch' && !!s.app);
  if (launch) {
    try {
      const resolved = interpolateStep(launch, env);
      if (resolved.kind === 'launch' && resolved.app) return resolved.app;
    } catch { /* unresolved variable; fall back below */ }
  }
  return flowIn.appId;
}

function flowSha256(flowIn: Flow, rawSource?: string | Buffer): string {
  if (rawSource !== undefined) return sha256Hex(rawSource);
  return flowSourceSha256(flowIn) ?? 'unknown';
}

function listArtifactFiles(dir?: string): string[] | undefined {
  if (!dir || !existsSync(dir)) return undefined;
  try {
    const files = readdirSync(dir)
      .filter((n) => !n.startsWith('.') && statSync(join(dir, n)).isFile())
      .sort()
      .map((n) => join(dir, n));
    return files.length ? files : undefined;
  } catch {
    return undefined;
  }
}

async function persistRunRecord(
  c: FlowClient,
  flowIn: Flow,
  res: FlowResult,
  device: Device | undefined,
  o: RunOptions,
  secrets: readonly string[],
  env: Record<string, string | undefined>,
  precollectedApp?: RunAppProvenance,
  targetAppId?: string,
): Promise<string | undefined> {
  try {
    const git = await readGitProvenance(flowIn.file ? dirname(flowIn.file) : process.cwd());
    const app: RunAppProvenance = precollectedApp ?? {
      id: targetAppId ?? fallbackTargetAppId(flowIn, env) ?? 'unknown',
      name: 'unknown',
      version: 'unknown',
      build: 'unknown',
    };
    const startedAt = Number.isFinite(Date.parse(res.startedAt)) ? new Date(Date.parse(res.startedAt)).toISOString() : new Date().toISOString();
    const endedAt = new Date(Date.parse(startedAt) + Math.max(0, Math.round(res.ms))).toISOString();
    const id = newRunId(startedAt);
    const files = listArtifactFiles(res.artifacts);
    const rawRecord: RunRecord = {
      schemaVersion: RUN_SCHEMA_VERSION,
      id,
      status: res.status,
      startedAt,
      endedAt,
      durationMs: Math.max(0, Math.round(res.ms)),
      attempts: Math.max(0, Math.floor(res.attempts)),
      owner: c.owner?.trim() || 'unknown',
      ...(res.message ? { message: res.message } : {}),
      flow: {
        name: flowIn.name,
        ...(flowIn.file ? { file: resolve(flowIn.file) } : {}),
        fileDisplay: publicFlowPath(flowIn.file, git.gitRoot),
        sha256: flowSha256(flowIn, o.rawSource),
        ...(flowIn.platform ? { platform: flowIn.platform } : {}),
      },
      source: {
        commit: git.commit,
        branch: git.branch,
        dirty: git.dirty,
      },
      device: {
        id: device?.id ?? o.deviceId ?? 'unknown',
        name: device?.name?.trim() || 'unknown',
        platform: device?.platform && (['android', 'ios', 'linux', 'other'] as const).includes(device.platform) ? device.platform : 'unknown',
        backend: device?.backend?.trim() || 'unknown',
        kind: device?.kind && (['virtual', 'physical', 'cloud'] as const).includes(device.kind) ? device.kind : 'unknown',
        osVersion: device?.osVersion?.trim() || 'unknown',
        model: device?.model?.trim() || 'unknown',
      },
      app,
      steps: res.steps.map((s) => ({
        index: s.index,
        description: s.description,
        status: s.status,
        ms: Math.max(0, Math.round(s.ms)),
        ...(s.message ? { message: s.message } : {}),
        ...(s.screenshot ? { screenshot: s.screenshot } : {}),
        ...(s.beforeScreenshot ? { beforeScreenshot: s.beforeScreenshot } : {}),
      })),
      ...((res.artifacts || res.report || files) ? {
        artifacts: {
          ...(res.artifacts ? { dir: res.artifacts } : {}),
          ...(res.report ? { report: res.report } : {}),
          ...(files ? { files } : {}),
        },
      } : {}),
    };
    const safeRecord = redactRunRecord(rawRecord, secrets);
    if (c.saveRun) await c.saveRun(safeRecord);
    else if (o.runsDir) writeRunRecord(safeRecord, o.runsDir);
    else return undefined;
    return id;
  } catch (e) {
    o.log?.(`  note: could not save run record: ${(e as Error).message}`);
    return undefined;
  }
}

interface AttemptOutput {
  result: FlowResult;
  device?: Device;
  app?: RunAppProvenance;
  targetAppId?: string;
}

async function attemptFlow(c: FlowClient, flowIn: Flow, o: RunOptions, attempt: number, attempts: number, secrets: string[]): Promise<AttemptOutput> {
  const log = o.log ?? (() => {});
  const t0 = Date.now(); const startedAt = new Date(t0).toISOString();
  const base: FlowResult = { name: flowIn.name, file: flowIn.file, status: 'pass', steps: [], ms: 0, attempts: attempt, startedAt };
  let device: Device;
  try { device = await c.device(o.deviceId); }
  catch (e) { return { result: { ...base, status: 'fail', message: `Device ${o.deviceId}: ${errInfo(e).message}`, ms: Date.now() - t0 } }; }
  base.device = `${device.name} (${device.osVersion ?? device.platform})`;
  const name = `${flowIn.name}${flowIn.file ? ` (${displayPath(flowIn.file)})` : ''}`;

  // platform / OS gates
  if (flowIn.platform && device.platform !== flowIn.platform) return { result: { ...base, status: 'skip', message: `for ${flowIn.platform}; ${device.name} is ${device.platform}`, ms: 0 }, device };
  const os = osVersionNumber(device.osVersion);
  if (flowIn.minOS && os && compareVersions(os, flowIn.minOS) < 0) return { result: { ...base, status: 'skip', message: `needs ${device.platform} ${flowIn.minOS} or later; ${device.name} has ${os}`, ms: 0 }, device };
  // A sleeping phone (idle sleep) is usable: taking its lease below wakes it.
  if (device.state !== 'running' && !device.sleep) return { result: { ...base, status: 'fail', message: `${device.name} is ${device.state}; boot it first (phonedock boot ${device.id})`, ms: 0 }, device };

  if (attempt === 1) log(`Flow: ${name} on ${device.name} (${device.osVersion ?? device.platform})`);
  const env = { ...flowIn.env, ...process.env, ...(o.env ?? {}) };
  let steps: Step[];
  try { steps = flowIn.steps.map((s) => interpolateStep(s, env)); }
  catch (e) { return { result: { ...base, status: 'fail', message: (e as Error).message, ms: Date.now() - t0 }, device }; }

  // lease for the run (released afterwards if this run took it)
  const held = device.lease?.owner === c.owner;
  try { await c.lease(device.id); }
  catch (e) { return { result: { ...base, status: 'fail', message: `Could not lease ${device.name}: ${errInfo(e).message}${errInfo(e).detail ? ` (${errInfo(e).detail!.split('\n')[0]})` : ''}`, ms: Date.now() - t0 }, device }; }
  if (device.sleep) device = await c.device(device.id).catch(() => device!);   // the lease woke it: its screen, state

  const ctx = new Ctx(c, device, flowIn, o);
  ctx.artifactDir = join(o.artifactsDir, `${slug(flowIn.name)}${attempts > 1 ? `-attempt${attempt}` : ''}`);
  const capture = async (i: number, phase: 'before' | 'after') => {
    const dir = ctx.artifactDir;
    try {
      const shot = await c.screenshot(device.id, { format: 'png' });
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `step-${String(i).padStart(3, '0')}-${phase}.png`);
      writeFileSync(path, shot.data); ctx.shots.push(path); return path;
    } catch { return undefined; } // Evidence capture must not change an action's delivery or assertion outcome.
  };
  const results: StepResult[] = [];
  let failed: StepResult | undefined;
  // Keep the lease for the whole run: a long `sleep` step or a slow app must not let it lapse (and an idle phone go to
  // sleep under the flow). One renewal at a time; a failed one is tried again next time (the lease outlasts a few), but
  // a phone someone else now holds fails the flow: what it did after that may not have been on this run's phone state.
  const renewEvery = o.leaseRenewMs ?? 200_000;
  let renewing: Promise<unknown> | undefined;
  let leaseLost: string | undefined;
  const renewTimer = setInterval(() => {
    if (renewing || leaseLost) return;
    renewing = c.lease(device!.id).then(() => undefined, (e) => {
      if (errInfo(e).code === 'lease_conflict') leaseLost = errInfo(e).message ?? 'someone else holds it';
    }).finally(() => { renewing = undefined; });
  }, renewEvery);
  renewTimer.unref?.();
  const lostStep = (i: number, s: Step): StepResult => ({ index: i + 1, step: redactLaunchStep(s), description: describeStep(s), status: 'fail', ms: 0, message: `lost the lease on ${device!.name}: ${leaseLost}` });
  let video: ActiveVideo | undefined;
  const marks: VideoMark[] = [];
  const stopOwnedVideo = async () => {
    if (!video?.owned || video.stopped) return;
    video.stopped = true;
    try {
      const stopped = await c.stopRecording!(device!.id);
      if (stopped.path) video.path = stopped.path;
      if (typeof stopped.durationSec === 'number') video.durationSec = stopped.durationSec;
      if (typeof stopped.sizeBytes === 'number') video.sizeBytes = stopped.sizeBytes;
      if (stopped.warning) video.warning = stopped.warning;
    } catch (e) { video.warning = `stopRecording failed: ${errInfo(e).message}`; }
  };
  try {
    if (o.recordVideo) {
      if (!c.startRecording || !c.stopRecording) {
        return { result: { ...base, status: 'fail', message: 'Video recording is not supported by this client (startRecording/stopRecording missing)', ms: Date.now() - t0 }, device };
      }
      try {
        const started = await c.startRecording(device.id, o.recordMaxSeconds !== undefined ? { maxSeconds: o.recordMaxSeconds } : {});
        const startMs = parseTimeMs(started.startedAt) ?? Date.now();
        video = { path: started.path ?? o.videoPath, startedAt: new Date(startMs).toISOString(), startedAtMs: startMs, recording: true, owned: true };
      } catch (e) {
        return { result: { ...base, status: 'fail', message: `Could not start recording on ${device.name}: ${errInfo(e).message}`, ms: Date.now() - t0 }, device };
      }
    } else if (o.recordingStartedAt !== undefined) {
      const startMs = parseTimeMs(o.recordingStartedAt);
      if (startMs === undefined) {
        return { result: { ...base, status: 'fail', message: 'recordingStartedAt must be an ISO time or epoch milliseconds', ms: Date.now() - t0 }, device };
      }
      video = { path: o.videoPath, startedAt: new Date(startMs).toISOString(), startedAtMs: startMs, recording: true, owned: false };
    }
    const markOriginMs = video?.recording ? video.startedAtMs : t0;
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]; const safeStep = redactLaunchStep(s); const desc = describeStep(s); const st = Date.now();
      if (o.signal?.aborted) { results.push({ index: i + 1, step: safeStep, description: desc, status: 'skip', ms: 0, message: 'cancelled' }); continue; }
      if (failed) { results.push({ index: i + 1, step: safeStep, description: desc, status: 'skip', ms: 0 }); continue; }
      if (leaseLost) { failed = lostStep(i, s); results.push(failed); log(stepLine(failed, steps.length)); continue; }
      let r: StepResult;
      const record = o.captureSteps && !['assert_visible', 'assert_not_visible', 'assert_text', 'sleep', 'wait_for', 'screenshot', 'mark'].includes(s.kind);
      const beforeScreenshot = record ? await capture(i + 1, 'before') : undefined;
      const markNow = s.kind === 'mark' ? Date.now() : 0;
      try {
        ctx.lastShot = undefined; ctx.actionPoint = undefined;
        const note = await ctx.run(s);
        r = { index: i + 1, step: safeStep, description: desc, status: 'pass', ms: Date.now() - st, ...(note ? { message: note } : {}), ...(ctx.lastShot ? { screenshot: ctx.lastShot } : {}) };
        if (s.kind === 'mark') {
          const atMs = Math.max(0, markNow - markOriginMs);
          marks.push({ name: s.name, atSeconds: atMs / 1000, atMs, stepIndex: i + 1, wallTime: new Date(markNow).toISOString() });
        }
      } catch (e) {
        const msg = e instanceof StepFailure ? e.message : ctx.explain(s, e);
        r = { index: i + 1, step: safeStep, description: desc, status: s.optional ? 'warn' : 'fail', ms: Date.now() - st, message: msg };
        if (!s.optional) failed = r;
      }
      if (beforeScreenshot) r.beforeScreenshot = beforeScreenshot;
      if (record) r.screenshot = await capture(i + 1, 'after');
      if (ctx.actionPoint) r.actionPoint = ctx.actionPoint;
      results.push(r);
      log(stepLine(r, steps.length));
    }
    await renewing;
    await stopOwnedVideo();
    if (leaseLost && !failed && steps.length) { failed = lostStep(steps.length - 1, steps[steps.length - 1]); failed.message = `${failed.message} (during or after the last step)`; }
    const videoMeta: FlowVideo | undefined = video
      ? { recording: video.recording, startedAt: video.startedAt, ...(video.path ? { path: video.path } : {}), ...(video.durationSec !== undefined ? { durationSec: video.durationSec } : {}), ...(video.sizeBytes !== undefined ? { sizeBytes: video.sizeBytes } : {}), ...(video.warning ? { warning: redactText(video.warning, secrets) } : {}) }
      : marks.length ? { recording: false, startedAt } : undefined;
    if (video?.path) {
      const marksFile = `${video.path}.marks.json`;
      const sidecar: VideoMarksFile = {
        schemaVersion: 1,
        video: { path: video.path, startedAt: video.startedAt, ...(video.durationSec !== undefined ? { durationSec: video.durationSec } : {}), ...(video.sizeBytes !== undefined ? { sizeBytes: video.sizeBytes } : {}), ...(video.warning ? { warning: redactText(video.warning, secrets) } : {}) },
        flow: { name: redactText(flowIn.name, secrets), ...(flowIn.file ? { file: flowIn.file } : {}), startedAt },
        marks: marks.map((m) => ({ ...m, name: redactText(m.name, secrets) })),
      };
      try {
        mkdirSync(dirname(video.path), { recursive: true });
        writeFileSync(marksFile, JSON.stringify(sidecar, null, 2) + '\n');
        if (videoMeta) videoMeta.marksFile = marksFile;
      } catch (e) {
        const warning = `could not write ${marksFile}: ${errInfo(e).message}`;
        if (videoMeta) videoMeta.warning = redactText(warning, secrets);
        log(`  note: ${warning}`);
      }
    }
    const res: FlowResult = { ...base, steps: results, ms: Date.now() - t0, status: failed ? 'fail' : 'pass', ...(failed ? { message: `step ${failed.index} (${failed.description}): ${failed.message}` } : {}), marks, ...(videoMeta ? { video: videoMeta } : {}) };
    if (failed) {
      const notRun = results.filter((r) => r.status === 'skip').length;
      if (notRun) log(`${' '.repeat(10 + String(steps.length).length)}(${notRun} later step${notRun === 1 ? '' : 's'} not run)`);
      res.artifacts = await saveArtifacts(c, device, flowIn, res, ctx.artifactDir, ctx.shots, secrets);
      log(`${' '.repeat(10 + String(steps.length).length)}Artifacts: ${res.artifacts}`);
    }
    if (o.signal?.aborted && res.status === 'pass') { res.status = 'fail'; res.message = 'cancelled'; }
    res.artifacts ??= ctx.artifactDir;
    res.report = writeFlowReport(join(ctx.artifactDir, 'report.html'), [res], secrets);
    writeFileSync(join(ctx.artifactDir, 'result.json'), JSON.stringify(redactValue({ ...res, shots: ctx.shots }, secrets), null, 2));
    // Collect app provenance while still holding the lease so another owner cannot swap builds in between.
    const targetAppId = ctx.launchedAppId
      ?? steps.find((s): s is Extract<Step, { kind: 'launch' }> => s.kind === 'launch' && !!s.app)?.app
      ?? flowIn.appId;
    const app = await resolveAppProvenance(c, device, targetAppId);
    return { result: res, device, app, targetAppId };
  } finally {
    // Keep the lease through evidence capture and app provenance lookup; a different owner must not alter the device first.
    if (video?.owned && !video.stopped) await stopOwnedVideo().catch(() => {});
    clearInterval(renewTimer); await renewing;
    if (!held) await c.releaseLease(device.id).catch(() => {});
  }
}

export function stepLine(r: StepResult, total: number): string {
  const tag = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', skip: 'SKIP' }[r.status];
  const n = String(r.index).padStart(String(total).length);
  const head = `  ${tag}  ${n}  ${r.description}`;
  const line = r.status === 'skip' && !r.message ? `${head}` : `${head.padEnd(64)} ${secs(r.ms).padStart(7)}`;
  if (!r.message) return line;
  const pad = ' '.repeat(10 + n.length);   // under the description
  return `${line}\n${r.message.split('\n').map((l) => pad + l).join('\n')}`;
}

/** Executes steps against one device. */
class Ctx {
  c: FlowClient; device: Device; flow: Flow; o: RunOptions;
  timeoutMs: number; idleBroken = false; shots: string[] = [];
  lastShot?: string;
  actionPoint?: { x: number; y: number };
  launchedAppId?: string;
  artifactDir: string;
  constructor(c: FlowClient, device: Device, flow: Flow, o: RunOptions) {
    this.c = c; this.device = device; this.flow = flow; this.o = o;
    this.artifactDir = join(o.artifactsDir, slug(flow.name));
    this.timeoutMs = o.timeoutMs ?? (device.platform === 'ios' ? 15_000 : 10_000);   // iOS accessibility reads are slower
  }
  get id() { return this.device.id; }

  async settle(maxMs = 3000, stableMs = 400) {
    if (this.o.settle === false) return;
    if (this.idleBroken) { await sleep(500); return; }
    try { await this.c.waitFor(this.id, { until: 'idle', stableMs, intervalMs: 150, timeoutMs: maxMs }); }
    catch (e) { if (errInfo(e).code === 'not_supported') { this.idleBroken = true; await sleep(500); } /* still moving: carry on */ }
  }

  /** The element a selector names, once it is visible (waits up to the step's timeout). */
  async locate(sel: Selector, timeoutMs: number, what = 'to be visible'): Promise<ElementMatch> {
    const t0 = Date.now();
    const pick = async () => {
      const r = await this.c.find(this.id, { ...findQuery(sel), ...(sel.index ? { index: sel.index } : {}) });
      if (r.match?.visible) return { m: r.match, r };
      const vis = sel.index ? undefined : r.matches.find((m) => m.visible);
      return { m: vis, r };
    };
    let got = await pick();
    if (got.m) return got.m;
    try {
      await this.c.waitFor(this.id, { until: 'visible', ...findQuery(sel), timeoutMs: Math.max(0, timeoutMs - (Date.now() - t0)) });
    } catch (e) {
      if (errInfo(e).code !== 'wait_timeout') throw e;
      const extra = hiddenNote(e);
      throw new StepFailure([`Expected ${describeSelector(sel)} ${what} within ${dur(timeoutMs)}, but it never appeared.`, ...(extra ? [extra] : []), `Screen now: ${screenNow(e) ?? got.r.summary ?? '?'}`].join('\n'));
    }
    got = await pick();
    if (!got.m) throw new StepFailure(`Expected ${describeSelector(sel)} ${what}${sel.index ? ` (match #${sel.index})` : ''}, but it was not there when looked up again.\nScreen now: ${got.r.summary ?? '?'}`);
    // it only just appeared: let the screen finish moving before acting on it
    if (Date.now() - t0 > 600) await this.settle(1500, 300);
    return (await pick()).m ?? got.m;
  }

  px(p: Point): [number, number] {
    if (p.unit === 'px') return [p.x, p.y];
    const w = this.device.screen?.width ?? 0, h = this.device.screen?.height ?? 0;
    if (!w || !h) throw new StepFailure('The screen size is unknown, so percent coordinates cannot be used');
    return [Math.round(p.x / 100 * w), Math.round(p.y / 100 * h)];
  }

  async run(s: Step): Promise<string | undefined> {
    const c = this.c, id = this.id;
    const to = s.timeoutMs ?? this.timeoutMs;
    const appOf = (a?: string) => {
      const x = a ?? this.flow.appId;
      if (!x) throw new StepFailure(`${s.kind} needs an app: write "${s.kind}: <app id>" or set appId: at the top of the flow`);
      return x;
    };
    switch (s.kind) {
      case 'launch': {
        const app = appOf(s.app);
        this.launchedAppId = app;
        if (s.stop) await c.terminate(id, app).catch(() => {});
        const launchOpts = s.arguments || s.env ? { ...(s.arguments ? { args: s.arguments } : {}), ...(s.env ? { env: s.env } : {}) } : undefined;
        try { await c.launch(id, app, launchOpts); }
        catch (e) {
          // The usual first failure in CI: the app was never installed on this device. Say so plainly.
          const apps = c.apps ? await c.apps(id, { system: true }).catch(() => undefined) : undefined;
          if (apps && !apps.some((a) => a.id === app)) {
            throw new StepFailure(`${app} isn’t installed on ${this.device.name}. Install it before the run: phonedock install ${this.device.name} <path to .apk or .app>`);
          }
          throw e;
        }
        await this.settle(8000, 600);
        return;
      }
      case 'terminate': await c.terminate(id, appOf(s.app)); await this.settle(); return;
      case 'tap': case 'long_press': case 'double_tap': {
        let x: number, y: number; let m: ElementMatch | undefined;
        if (s.at) [x, y] = this.px(s.at);
        else { m = await this.locate(s.sel!, to); x = m.center.x; y = m.center.y; }
        this.actionPoint = { x, y };
        if (s.kind === 'tap') await c.tap(id, x, y, m ? (m.text || m.label || undefined) : undefined, m ? { selector: tapSel(s.sel!), element: { type: m.type, ...(m.id ? { id: m.id } : {}) } } : undefined);
        else if (s.kind === 'long_press') await c.longPress(id, x, y, s.durationMs);
        else await c.doubleTap(id, x, y);
        await this.settle();
        return;
      }
      case 'fill': {
        let r;
        if (s.at) { const [x, y] = this.px(s.at); r = await c.fill(id, { x, y, value: s.value, submit: s.submit, clear: s.clear, secret: s.secret }); }
        else {
          await this.locate(s.field!, to);
          r = await c.fill(id, { ...findQuery(s.field!), ...(s.field!.index ? { index: s.field!.index } : {}), value: s.value, submit: s.submit, clear: s.clear, secret: s.secret });
        }
        await this.settle();
        if (r.verified === false && !s.secret) throw new StepFailure(`Typed ${JSON.stringify(s.value)} into ${s.at ? 'the field' : describeSelector(s.field)}, but it shows ${JSON.stringify(r.finalValue ?? '')}${r.warnings?.length ? ` (${r.warnings.join('; ')})` : ''}`);
        return r.warnings?.length ? r.warnings.join('; ') : undefined;
      }
      case 'type': await c.type(id, s.text, { secret: s.secret }); if (s.submit) await c.key(id, 'enter'); await this.settle(); return;
      case 'key': await c.key(id, s.key as Parameters<FlowClient['key']>[1]); await this.settle(); return;
      case 'back': await c.goBack(id); await this.settle(); return;
      case 'home': await c.systemGesture(id, 'go_home'); await this.settle(); return;
      case 'hide_keyboard': await c.hideKeyboard(id); await this.settle(1500); return;
      case 'scroll_to': {
        const r = await c.scrollTo(id, s.sel.text ?? '', { ...(s.sel.id ? { id: s.sel.id } : {}), ...(s.sel.type ? { type: s.sel.type } : {}), ...(s.sel.match ? { match: s.sel.match } : {}), ...(s.direction ? { direction: s.direction } : {}), ...(s.max !== undefined ? { maxScrolls: s.max } : {}) });
        if (!r.found) throw new StepFailure(`Scrolled ${r.direction} ${r.scrolls} time${r.scrolls === 1 ? '' : 's'} looking for ${describeSelector(s.sel)}: ${r.reason ?? 'not found'}.\nScreen now: ${r.summary ?? '?'}`);
        await this.settle(1500);
        return;
      }
      case 'swipe': {
        if (s.from && s.to) { const [x1, y1] = this.px(s.from); const [x2, y2] = this.px(s.to); await c.swipe(id, x1, y1, x2, y2, s.durationMs); }
        else await c.swipeDirection(id, s.direction!, { ...(s.distance !== undefined ? { distance: s.distance } : {}), ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}) });
        await this.settle();
        return;
      }
      case 'wait_for': {
        if (s.until === 'idle') {
          try { await c.waitFor(id, { until: 'idle', timeoutMs: s.timeoutMs ?? Math.max(to, 5000), ...(s.stableMs !== undefined ? { stableMs: s.stableMs } : {}) }); }
          catch (e) { if (errInfo(e).code === 'wait_timeout') throw new StepFailure(`The screen kept changing for ${dur(s.timeoutMs ?? Math.max(to, 5000))}.\nScreen now: ${screenNow(e) ?? '?'}`); throw e; }
          return;
        }
        if (s.until === 'visible') { await this.locate(s.sel!, to); return; }
        try { await c.waitFor(id, { until: 'gone', ...findQuery(s.sel!), timeoutMs: to, ...(s.stableMs !== undefined ? { stableMs: s.stableMs } : {}) }); }
        catch (e) { if (errInfo(e).code === 'wait_timeout') throw new StepFailure(`Expected ${describeSelector(s.sel)} to go away within ${dur(to)}, but it is still there.\nScreen now: ${screenNow(e) ?? '?'}`); throw e; }
        return;
      }
      case 'settings': await c.setSettings(id, s.settings); await this.settle(); return;
      case 'set_appearance': await c.setAppearance(id, s.mode); await this.settle(); return;
      case 'rotate': {
        await c.rotate(id, s.orientation);
        await this.settle(4000);
        try { this.device = await c.device(id); } catch { /* keep the old size */ }
        return;
      }
      case 'open_url': await c.openUrl(id, s.url); await this.settle(6000, 600); return;
      case 'gesture': await c.systemGesture(id, s.gesture as Parameters<FlowClient['systemGesture']>[1]); await this.settle(); return;
      case 'alert': {
        const r = await c.handleAlert(id, s.action === 'button' ? { button: s.button! } : s.action) as { handled?: boolean; ok?: boolean; reason?: string };
        if (r && r.handled === false) throw new StepFailure(`No system prompt to ${s.action === 'button' ? `press "${s.button}" on` : s.action}${r.reason ? ` (${r.reason})` : ''}`);
        await this.settle();
        return;
      }
      case 'sleep': await sleep(s.ms); return;
      case 'mark': return;
      case 'assert_visible': await this.locate(s.sel, to); return;
      case 'assert_not_visible': {
        try { await c.waitFor(id, { until: 'gone', ...findQuery(s.sel), timeoutMs: to }); }
        catch (e) { if (errInfo(e).code === 'wait_timeout') throw new StepFailure(`Expected ${describeSelector(s.sel)} not to be on screen, but it is still there after ${dur(to)}.\nScreen now: ${screenNow(e) ?? '?'}`); throw e; }
        return;
      }
      case 'assert_text': {
        const t0 = Date.now(); let last = ''; let summary: string | undefined; let seen = false;
        const want = s.equals !== undefined ? `to be ${JSON.stringify(s.equals)}` : s.contains !== undefined ? `to contain ${JSON.stringify(s.contains)}` : `to match /${s.matches}/`;
        const ok = (v: string) => (s.equals !== undefined ? v.trim() === s.equals.trim() : s.contains !== undefined ? v.toLowerCase().includes(s.contains.toLowerCase()) : new RegExp(s.matches!).test(v));
        for (;;) {
          const r = await c.find(id, { ...findQuery(s.field), ...(s.field.index ? { index: s.field.index } : {}) });
          summary = r.summary;
          const m = r.match;
          if (m) { seen = true; last = m.value ?? m.text ?? m.label ?? ''; if (ok(last)) return; }
          if (Date.now() - t0 >= to) break;
          await sleep(300);
        }
        throw new StepFailure(seen ? `Expected ${describeSelector(s.field)} ${want}, but it is ${JSON.stringify(last)}.` : `Expected ${describeSelector(s.field)} ${want}, but no such element is on screen.\nScreen now: ${summary ?? '?'}`);
      }
      case 'screenshot': {
        const shot = await c.screenshot(id, { format: 'png' });
        const dir = this.artifactDir;
        mkdirSync(dir, { recursive: true });
        const out = join(dir, `${slug(s.name)}.png`);
        writeFileSync(out, shot.data); this.shots.push(out); this.lastShot = out;
        if (!s.baseline) return `saved ${out}`;
        const base = baselinePath(s.baseline, this.flow.file, this.o.baselineRoot);
        const mode = this.o.baselineMode ?? 'compare';
        if (!['compare', 'record', 'update'].includes(mode)) throw new StepFailure('baselineMode must be compare, record or update');
        if (mode === 'update' || (mode === 'record' && !existsSync(base))) {
          mkdirSync(dirname(base), { recursive: true });
          // Recheck after directory creation so an existing symlink cannot redirect the write outside the root.
          const checked = baselinePath(s.baseline, this.flow.file, this.o.baselineRoot);
          if (mode === 'record') writeFileSync(checked, shot.data, { flag: 'wx' });
          else {
            // Replacing the entry atomically avoids mutating another file through an existing hard link.
            const tmp = join(dirname(checked), `.pd-baseline-${randomUUID()}.tmp`);
            try { writeFileSync(tmp, shot.data, { flag: 'wx' }); renameSync(tmp, checked); }
            finally { rmSync(tmp, { force: true }); }
          }
          return `baseline ${mode === 'update' ? 'updated' : 'recorded'}: ${base}`;
        }
        if (!existsSync(base)) throw new StepFailure(`Baseline is missing: ${base}. Record it explicitly with baselineMode="record" after reviewing the screenshot.`);
        const diff = await (this.o.compareImages ?? compareImages)(readFileSync(base), shot.data, { mode: s.comparison, pixelThreshold: s.pixelThreshold, ignore: s.ignore });
        if (!Number.isFinite(diff) || diff < 0 || diff > 1) throw new StepFailure('The image comparison did not return a valid difference fraction');
        const tol = s.tolerance ?? 0.02;
        if (diff > tol) throw new StepFailure(`The screen differs from ${displayPath(base)}: ${(diff * 100).toFixed(1)}% changed (tolerance ${(tol * 100).toFixed(1)}%). Now: ${out}`);
        return `matches the baseline (${(diff * 100).toFixed(1)}% changed)`;
      }
    }
  }

  /** A readable failure message for an error from the client. */
  explain(s: Step, e: unknown): string {
    const x = errInfo(e);
    const scr = screenNow(e);
    const first = (x.detail ?? '').split('\n').find((l) => l && !/^Screen now/.test(l));
    const what = x.message ?? String(e);
    return [`${what}${first && first !== what ? ` (${first})` : ''}`, ...(scr ? [`Screen now: ${scr}`] : [])].join('\n');
  }
}

async function saveArtifacts(c: FlowClient, device: Device, flow: Flow, res: FlowResult, dir: string, shots: string[], secrets: string[]): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const tryWrite = async (name: string, get: () => Promise<string | Buffer>) => {
    try { const data = await get(); writeFileSync(join(dir, name), typeof data === 'string' ? redactText(data, secrets) : data); } catch (e) { writeFileSync(join(dir, `${name}.error.txt`), redactText(`${errInfo(e).message ?? e}\n`, secrets)); }
  };
  await tryWrite('failure.png', async () => (await c.screenshot(device.id, { format: 'png' })).data);
  await tryWrite('ui.txt', () => c.uiText(device.id));
  await tryWrite('ui.json', async () => JSON.stringify(redactValue(await c.ui(device.id), secrets), null, 2));
  await tryWrite('logs.txt', () => c.logs(device.id, { lines: 500 }));
  if (flow.appId) await tryWrite('app.log', () => c.logs(device.id, { lines: 300, app: flow.appId }));
  writeFileSync(join(dir, 'steps.txt'), redactText(`${flow.name}${flow.file ? ` (${flow.file})` : ''} on ${res.device}\n${res.steps.map((r) => stepLine(r, res.steps.length)).join('\n')}\n\n${res.message ?? ''}\n`, secrets));
  writeFileSync(join(dir, 'result.json'), JSON.stringify(redactValue({ ...res, artifacts: dir, shots }, secrets), null, 2));
  return dir;
}

// ── many flows, JUnit ──────────────────────────────────────────────────────
export interface SuiteResult { flows: FlowResult[]; passed: number; failed: number; skipped: number; ms: number; artifactsDir: string; report?: string }

interface SuiteSidecarFlow {
  meta: { name: string; file?: string; startedAt: string };
  video: VideoMarksFile['video'];
  marks: VideoMark[];
}
/** Merge marks into `<video>.marks.json` when more than one flow in the suite shares the same video path. */
function mergeSuiteVideoSidecar(r: FlowResult, sidecars: Map<string, SuiteSidecarFlow[]>, log: (line: string) => void): void {
  const video = r.video; const path = video?.path; const marksFile = video?.marksFile;
  if (!video || !path || !marksFile) return;
  const meta: VideoMarksFile['flow'] = { name: r.name, ...(r.file ? { file: r.file } : {}), startedAt: r.startedAt };
  const videoMeta: VideoMarksFile['video'] = {
    path, startedAt: video.startedAt,
    ...(video.durationSec !== undefined ? { durationSec: video.durationSec } : {}),
    ...(video.sizeBytes !== undefined ? { sizeBytes: video.sizeBytes } : {}),
    ...(video.warning ? { warning: video.warning } : {}),
  };
  const flow: SuiteSidecarFlow = { meta, video: videoMeta, marks: r.marks ?? [] };
  const prior = sidecars.get(path);
  if (!prior) { sidecars.set(path, [flow]); return; }
  const all = [...prior, flow];
  sidecars.set(path, all);
  const first = all[0];
  const latest = (pick: (v: VideoMarksFile['video']) => string | number | undefined) => {
    for (let i = all.length - 1; i >= 0; i--) { const v = pick(all[i].video); if (v !== undefined) return v; }
    return undefined;
  };
  const durationSec = latest((v) => v.durationSec);
  const sizeBytes = latest((v) => v.sizeBytes);
  const warning = latest((v) => v.warning);
  const sidecar: VideoMarksFile = {
    schemaVersion: 1,
    video: {
      path, startedAt: first.video.startedAt,
      ...(typeof durationSec === 'number' ? { durationSec } : {}),
      ...(typeof sizeBytes === 'number' ? { sizeBytes } : {}),
      ...(typeof warning === 'string' ? { warning } : {}),
    },
    flow: first.meta,
    flows: all.map((f) => f.meta),
    marks: all.flatMap((f) => f.marks.map((m) => ({ ...m, flowName: f.meta.name }))),
  };
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(marksFile, JSON.stringify(sidecar, null, 2) + '\n');
  } catch (e) {
    const msg = `could not write ${marksFile}: ${errInfo(e).message}`;
    if (r.video) r.video.warning = msg;
    log(`  note: ${msg}`);
  }
}

/** Load and run flow files in order. Files that don't parse fail (a broken flow must not pass CI). */
export async function runFlowFiles(c: FlowClient, files: string[], o: RunOptions): Promise<SuiteResult> {
  const t0 = Date.now(); const flows: FlowResult[] = []; const log = o.log ?? (() => {});
  const sidecars = new Map<string, SuiteSidecarFlow[]>();
  for (const f of files) {
    if (o.signal?.aborted) break;
    let flow: Flow;
    let rawBytes: Buffer;
    try {
      rawBytes = readFileSync(f);
      flow = parseFlow(rawBytes.toString('utf8'), f);
    } catch (e) {
      const r: FlowResult = { name: basename(f).replace(FLOW_FILE, ''), file: f, status: 'fail', message: `invalid flow: ${(e as Error).message}`, steps: [], ms: 0, attempts: 1, startedAt: new Date().toISOString() };
      log(`FAIL  ${displayPath(f)}: ${r.message}`); flows.push(r); continue;
    }
    for (const w of flow.warnings) log(`  note: ${displayPath(f)}: ${w}`);
    if (o.platform && flow.platform && flow.platform !== o.platform) {
      const env = { ...flow.env, ...process.env, ...(o.env ?? {}) };
      const secrets = collectFlowSecrets(flow, env);
      const skipped: FlowResult = redactFlowResult(
        { name: flow.name, file: f, status: 'skip', message: `for ${flow.platform} (--platform ${o.platform})`, steps: [], ms: 0, attempts: 0, startedAt: new Date().toISOString() },
        secrets,
      );
      if (o.recordRun !== false) {
        const device = await c.device(o.deviceId).catch(() => undefined);
        const runId = await persistRunRecord(c, flow, skipped, device, { ...o, rawSource: rawBytes }, secrets, env);
        if (runId) skipped.runId = runId;
      }
      flows.push(skipped);
      log(redactText(`SKIP  ${flow.name}: for ${flow.platform}`, secrets)); continue;
    }
    const r = await runFlow(c, flow, { ...o, rawSource: rawBytes });
    mergeSuiteVideoSidecar(r, sidecars, log);
    flows.push(r);
    const at = r.steps.find((s) => s.status === 'fail');
    const how = r.status === 'pass' ? `${r.steps.length} steps` : at ? `failed at step ${at.index} of ${r.steps.length}` : 'did not run';
    log(r.status === 'skip' ? `SKIP  ${r.name}: ${r.message}` : `${r.status === 'pass' ? 'PASS' : 'FAIL'}  ${r.name} (${how}, ${secs(r.ms)}${r.attempts > 1 ? `, attempt ${r.attempts}` : ''})`);
    if (r.status === 'fail' && !r.steps.length && r.message) log(`      ${r.message}`);
    log('');
  }
  const suite: SuiteResult = { flows, passed: flows.filter((f) => f.status === 'pass').length, failed: flows.filter((f) => f.status === 'fail').length, skipped: flows.filter((f) => f.status === 'skip').length, ms: Date.now() - t0, artifactsDir: o.artifactsDir };
  suite.report = writeSuiteReport(suite);
  return suite;
}

const xml = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!)
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

/** JUnit XML: one testsuite, one testcase per flow (steps in system-out). */
export function junitXml(s: SuiteResult, suiteName = 'phonedock flows'): string {
  const t = (ms: number) => (ms / 1000).toFixed(3);
  const cases = s.flows.map((f) => {
    const cls = f.file ? displayPath(f.file) : 'phonedock';
    const out = [f.device ? `device: ${f.device}` : '', ...f.steps.map((r) => stepLine(r, f.steps.length)), f.artifacts ? `artifacts: ${f.artifacts}` : '', f.attempts > 1 ? `attempts: ${f.attempts}` : ''].filter(Boolean).join('\n');
    const body = f.status === 'fail' ? `      <failure message="${xml((f.message ?? 'failed').split('\n')[0])}" type="FlowFailure">${xml(f.message ?? '')}${f.artifacts ? xml(`\nArtifacts: ${f.artifacts}`) : ''}</failure>\n`
      : f.status === 'skip' ? `      <skipped message="${xml(f.message ?? '')}"/>\n` : '';
    return `    <testcase classname="${xml(cls)}" name="${xml(f.name)}" time="${t(f.ms)}"${f.file ? ` file="${xml(cls)}"` : ''}>\n${body}${out ? `      <system-out>${xml(out)}</system-out>\n` : ''}    </testcase>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${xml(suiteName)}" tests="${s.flows.length}" failures="${s.failed}" errors="0" skipped="${s.skipped}" time="${t(s.ms)}">\n`
    + `  <testsuite name="${xml(suiteName)}" tests="${s.flows.length}" failures="${s.failed}" errors="0" skipped="${s.skipped}" time="${t(s.ms)}" timestamp="${new Date(Date.now() - s.ms).toISOString().slice(0, 19)}">\n${cases.join('\n')}\n  </testsuite>\n</testsuites>\n`;
}
