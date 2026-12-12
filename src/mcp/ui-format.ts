// Shared compact UI formatter for MCP `get_ui` and action `observe: "ui" | "both"`.
// Handles session observation counters, unchanged-screen suppression (hashing exact printed output),
// snapshot binding, and strict element/character size caps.
import { AsyncLocalStorage } from 'node:async_hooks';
import { windowsLine } from '../backends/android-windows.ts';
import { outlineHash } from '../core/ui-hash.ts';
import type { Device, UiElement, UiTree } from '../core/types.ts';
import { promptWarning } from './tools-extra.ts';
import type { McpContext, ScaleInfo } from './server.ts';

export type ObserveMode = 'none' | 'image' | 'ui' | 'both';
export const OBSERVE_MAX_ELEMENTS = 120;
export const OBSERVE_MAX_CHARS = 8000;
const HASH_PLACEHOLDER = '0'.repeat(16);

/** What the agent has been shown of one device: the snapshot its refs resolve against, the get_ui(diff) baseline,
 *  the unchanged-screen hash, whether its last image was off the standard space, and whether it has seen a tree. */
export interface DeviceObs {
  snapshot?: string;
  outline?: { lines: string[] };
  hash?: string;
  offSpace?: { width: number; height: number; factor: number };
  delivered: boolean;
}

/** Observations a batch step made, per device, not yet in the session: a step's response is delivered only if it is
 *  the batch's last, and only when the batch returns. Until then a concurrent call (tap(ref=…) on the same device)
 *  must resolve against what the agent was really shown, so batch steps write here and the batch commits the
 *  delivered step's stage when it returns (#7). */
export type ObsStage = Map<string, StagedDevice>;
interface StagedDevice {
  /** Every field the stage wrote; committed as is when nothing else was delivered for the device meanwhile. */
  patch: Partial<DeviceObs>;
  /** Set when an observation's text depended on the session's baseline: it was suppressed ("Screen unchanged") or
   *  diffed against it. If another call delivered something for the device before this stage commits, that text
   *  would describe a screen relative to one the session no longer holds, so the commit swaps in `fullText` and
   *  publishes `fullPatch` (outline, hash and binding of that full rendering), then whatever the stage wrote after. */
  dependent?: { base: Baseline; text: string; fullText: string; fullPatch: Partial<DeviceObs>; later: Partial<DeviceObs> };
}
/** What the agent was last given for a device, as the session holds it: the suppression hash, the diff outline and
 *  the ref binding. A suppressed or diffed rendering is only true against exactly this; any change to it (a get_ui,
 *  or a wait_for(visible) that rebinds refs and clears the hash and outline) means it no longer is. */
interface Baseline { hash: string; outline?: { lines: string[] }; snapshot?: string; delivered: boolean }
function baselineOf(o: DeviceObs): Baseline {
  return { hash: o.hash ?? '', outline: o.outline, snapshot: o.snapshot, delivered: o.delivered };
}
const sameBaseline = (a: Baseline, b: Baseline) =>
  a.hash === b.hash && a.outline === b.outline && a.snapshot === b.snapshot && a.delivered === b.delivered;
const stageStore = new AsyncLocalStorage<ObsStage>();
/** A tool result may carry this: a synchronous function the tool wrapper calls right after awaiting the handler, to
 *  commit observations and build the real reply (batch uses it; see the wrapper in server.ts). */
export const OBS_FINALIZE: unique symbol = Symbol('phonedock.obsFinalize');

/** Run fn with its observation writes staged in `stage` (reads see the stage over the session). */
export function runStaged<T>(stage: ObsStage, fn: () => Promise<T>): Promise<T> {
  return stageStore.run(stage, fn);
}

function sessionObs(ctx: McpContext, id: string): DeviceObs {
  return {
    snapshot: ctx.snapshots?.get(id), outline: ctx.outlines?.get(id), hash: ctx.uiObs?.get(id)?.hash,
    offSpace: ctx.offSpace?.get(id), delivered: Boolean(ctx.deliveredTree?.has(id)),
  };
}

/** A device's observation state as the current call sees it: its own staged writes over the session's. */
export function readObs(ctx: McpContext, id: string): DeviceObs {
  return { ...sessionObs(ctx, id), ...stageStore.getStore()?.get(id)?.patch };
}

function applyObs(ctx: McpContext, id: string, p: Partial<DeviceObs>): void {
  const put = <V>(m: Map<string, V>, v: V | undefined) => { if (v === undefined) m.delete(id); else m.set(id, v); };
  if ('snapshot' in p) put(ctx.snapshots ??= new Map(), p.snapshot);
  if ('outline' in p) put(ctx.outlines ??= new Map(), p.outline);
  if ('offSpace' in p) put(ctx.offSpace ??= new Map(), p.offSpace);
  if ('hash' in p) { const m = ctx.uiObs ??= new Map(); m.set(id, { hash: p.hash ?? '', count: m.get(id)?.count ?? 0 }); }
  if ('delivered' in p) { const set = ctx.deliveredTree ??= new Set(); if (p.delivered) set.add(id); else set.delete(id); }
}

/** Record what the agent is shown of a device: staged while a tool call (or batch step) runs, committed when its
 *  reply is ready; straight into the session only outside any stage. A key present with `undefined` clears it. */
export function writeObs(ctx: McpContext, id: string, patch: Partial<DeviceObs>): void {
  const stage = stageStore.getStore();
  if (!stage) { applyObs(ctx, id, patch); return; }
  const e = stage.get(id) ?? { patch: {} };
  e.patch = { ...e.patch, ...patch };
  if (e.dependent) e.dependent.later = { ...e.dependent.later, ...patch };
  stage.set(id, e);
}

/** Inside a stage, whether the device's baseline (suppression hash, diff outline) would be read from the session
 *  rather than from this stage's own writes, what that baseline is, and what the stage had written before this
 *  rendering (kept if the rendering is later swapped for its full form). Undefined outside a stage. */
interface StageView { hash: boolean; outline: boolean; base: Baseline; before: Partial<DeviceObs> }
function sessionBaseline(ctx: McpContext, id: string): StageView | undefined {
  const stage = stageStore.getStore();
  if (!stage) return undefined;
  const p = stage.get(id)?.patch ?? {};
  return { hash: !('hash' in p), outline: !('outline' in p), base: baselineOf(sessionObs(ctx, id)), before: { ...p } };
}

/** Remember that `text` was rendered against the session baseline (see StagedDevice.dependent). The full form's
 *  state goes over what the stage wrote before this rendering (an image space reset, say), never instead of it. */
function recordDependent(ctx: McpContext, id: string, view: StageView, text: string, fullText: string, fullPatch: Partial<DeviceObs>): void {
  const e = stageStore.getStore()?.get(id);
  if (!e || e.dependent) return;
  e.dependent = { base: view.base, text, fullText, fullPatch: { ...view.before, ...fullPatch }, later: {} };
}

/** A rendering of `device` the response must show in full: the content block reading `from` becomes `to`. */
export interface ObsSwap { device: string; from: string; to: string }

/** Commit a delivered batch's observations to the session, synchronously (so atomically): only the fields it wrote,
 *  so state another call delivered meanwhile (another device, or a field the stage never touched) is kept. When a
 *  suppressed or diffed observation's baseline changed meanwhile, it publishes the full rendering's state instead and
 *  returns the text replacements the response needs to match what is committed. */
export function commitObs(ctx: McpContext, stage: ObsStage): ObsSwap[] {
  const swaps: ObsSwap[] = [];
  for (const [id, e] of stage) {
    const dep = e.dependent;
    if (dep && !sameBaseline(baselineOf(sessionObs(ctx, id)), dep.base)) {
      applyObs(ctx, id, dep.fullPatch);
      applyObs(ctx, id, dep.later);
      swaps.push({ device: id, from: dep.text, to: dep.fullText });
    } else {
      applyObs(ctx, id, e.patch);
    }
  }
  return swaps;
}

/** Next observation number for a device. The counter is session-wide and never rolls back, staged or not, so an
 *  obs=#n the agent never saw is simply skipped. */
function nextObsCount(ctx: McpContext, id: string): number {
  const m = ctx.uiObs ??= new Map();
  const count = (m.get(id)?.count ?? 0) + 1;
  m.set(id, { hash: m.get(id)?.hash ?? '', count });
  return count;
}

/** Resolve `observe` + legacy `return_screenshot`, rejecting conflicting combinations before sending input. */
export function resolveObserve(observe?: ObserveMode, returnScreenshot?: boolean): ObserveMode {
  if (returnScreenshot === true && (observe === 'none' || observe === 'ui')) {
    throw new Error(`Conflicting options: return_screenshot=true cannot be combined with observe="${observe}". Use observe="image" or observe="both" instead.`);
  }
  if (observe !== undefined) return observe;
  if (returnScreenshot === true) return 'image';
  return 'none';
}

const shortType = (t?: string) => (t ?? '').split('.').pop() ?? '';
const TOGGLE = /^(Switch|Toggle|CheckBox|ToggleButton|SwitchCompat|SwitchMaterial|MaterialSwitch)$/i;
const HUMAN_SCREENS: [RegExp, string][] = [
  [/\bcaptcha\b|I.m not a robot|verify (that )?you.?re (a )?human/i, 'a CAPTCHA'],
];

export function humanNeeded(texts: string[]): string | undefined {
  const all = texts.join('\n');
  for (const [re, what] of HUMAN_SCREENS) if (re.test(all)) return what;
  return undefined;
}

/** Tap-ready point (same rule as the daemon): a toggle row with its own inner switch is tapped on the switch. */
function tapPoint(e: UiElement): { x: number; y: number } {
  const c = (b: UiElement['bounds']) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  if (TOGGLE.test(shortType(e.type)) && e.children?.length) {
    const stack = [...e.children];
    while (stack.length) {
      const k = stack.shift()!;
      if (TOGGLE.test(shortType(k.type)) && k.bounds.width < e.bounds.width) return c(k.bounds);
      stack.push(...(k.children ?? []));
    }
  }
  return c(e.bounds ?? { x: 0, y: 0, width: 0, height: 0 });
}

/** Fit any action-mode block strictly within `maxChars`, appending an explicit truncation notice when cut. */
function capActionBlock(block: string, maxChars: number | undefined, foot: string): { text: string; capped: boolean } {
  if (maxChars === undefined || block.length <= maxChars) return { text: block, capped: false };
  const suffix = `…\n${foot}`;
  if (suffix.length >= maxChars) return { text: foot.slice(0, maxChars), capped: true };
  return { text: `${block.slice(0, maxChars - suffix.length)}${suffix}`, capped: true };
}

export interface FormatUiOptions {
  ctx: McpContext;
  device: Device;
  tree: UiTree;
  scale: ScaleInfo;
  mode: 'full' | 'action';
  coordinateSpace?: 'image' | 'device';
  includeAll?: boolean;
  fullText?: boolean;
  visibleOnly?: boolean;
  interactiveOnly?: boolean;
  diff?: boolean;
  maxLines?: number;
  maxElements?: number;
  maxChars?: number;
}

export interface FormatUiResult {
  text: string;
  hash: string;
  obsCount: number;
  unchanged: boolean;
  totalElements: number;
  shownElements: number;
  truncated: boolean;
}

/** Format a UiTree for MCP, updating session snapshot, outline cache, and obs counter/hash.
 *  The MCP hash is computed over the exact printed outline (element lines in reported coordinates,
 *  prompt/human warnings, OCR notes, and overlay window lines), so equal hashes guarantee identical output. */
export function formatUiObservation(opts: FormatUiOptions): FormatUiResult {
  const { ctx, device: d, tree, mode } = opts;
  if (opts.coordinateSpace !== 'device' && readObs(ctx, d.id).offSpace) writeObs(ctx, d.id, { offSpace: undefined });
  const baseline = sessionBaseline(ctx, d.id);
  const prev = readObs(ctx, d.id);
  const prevHash = prev.hash;
  const obsCount = nextObsCount(ctx, d.id);

  const s = opts.coordinateSpace === 'device' ? { ...opts.scale, scale: 1 } : opts.scale;
  const sc = s.scale || 1;
  const maxLines = mode === 'action' ? (opts.maxElements ?? OBSERVE_MAX_ELEMENTS) : (opts.maxLines ?? 400);
  const maxChars = mode === 'action' ? (opts.maxChars ?? OBSERVE_MAX_CHARS) : undefined;

  const lines: string[] = [];
  let total = 0;
  const texts: string[] = [];
  let cutSome = false;
  const cut = (t: string, n: number) => {
    if (opts.fullText || t.length <= n) return t;
    cutSome = true;
    return t.slice(0, n - 3) + '…';
  };

  const walk = (els: UiElement[] | undefined, depth: number) => {
    for (const e of els ?? []) {
      const bounds = e.bounds;
      const offscreen = bounds && tree.screen?.width && tree.screen?.height
        && (bounds.x + bounds.width <= 0 || bounds.y + bounds.height <= 0 || bounds.x >= tree.screen.width || bounds.y >= tree.screen.height);
      if (opts.visibleOnly !== false && offscreen) continue;
      if (e.text || e.label) texts.push(`${e.text ?? ''} ${e.label ?? ''}`);
      const interesting = opts.interactiveOnly
        ? Boolean(e.clickable || e.scrollable || e.focused || /(?:TextField|EditText|TextInput|SecureTextField)$/.test(e.type))
        : Boolean(opts.includeAll || e.text || e.label || e.id || e.value || e.placeholder || e.clickable || e.scrollable || e.focused);
      if (interesting) {
        total++;
        if (lines.length < maxLines) {
          const b = e.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
          const tp = tapPoint(e);
          const cx = Math.round(tp.x / sc);
          const cy = Math.round(tp.y / sc);
          const parts = [`${'  '.repeat(Math.min(depth, 12))}${e.ref}`, shortType(e.type)];
          if (e.text) parts.push(JSON.stringify(cut(e.text, 80)));
          if (e.label && e.label !== e.text) parts.push(`label=${JSON.stringify(cut(e.label, 80))}`);
          if (e.id) parts.push(`id=${e.id.replace(/^.*:id\//, '')}`);
          if (e.value && e.value !== e.text && !(e.checked !== undefined && /^[01]$/.test(e.value))) parts.push(`value=${JSON.stringify(cut(e.value, 60))}`);
          if (e.placeholder) parts.push(`placeholder=${JSON.stringify(cut(e.placeholder, 60))}${e.text || e.value ? '' : ' (empty)'}`);
          parts.push(`@(${cx},${cy})`, `${Math.round(b.width / sc)}x${Math.round(b.height / sc)}`);
          const flags = [
            e.clickable && 'clickable', e.scrollable && 'scrollable', e.focused && 'focused', e.selected && 'selected',
            e.checked === true && 'on', e.checked === false && 'off', e.enabled === false && 'disabled', e.ocr && 'ocr',
          ].filter(Boolean);
          if (flags.length) parts.push(`[${flags.join(',')}]`);
          lines.push(parts.join(' '));
        }
      }
      walk(e.children, interesting ? depth + 1 : depth);
    }
  };
  walk(tree.root, 0);

  const needs = humanNeeded(texts);
  const pr = tree.prompt;
  const warnings = [
    needs ? `NEEDS A HUMAN? This looks like ${needs}. Don't guess credentials or approve it yourself: call request_human(reason="…") and wait, then get_ui again.` : '',
    pr && !(pr.needsHuman && needs) ? promptWarning(pr) : '',
  ].filter(Boolean);

  const space = opts.coordinateSpace === 'device'
    ? `device pixels (${s.deviceWidth || tree.screen?.width}x${s.deviceHeight || tree.screen?.height})`
    : `image space ${s.imageWidth}x${s.imageHeight} (device ${s.deviceWidth}x${s.deviceHeight}, scale ${+sc.toFixed(4)})`;
  const om = tree.ocr;
  const over = windowsLine(tree.windows?.map((w) => ({
    ...w,
    bounds: { x: Math.round(w.bounds.x / sc), y: Math.round(w.bounds.y / sc), width: Math.round(w.bounds.width / sc), height: Math.round(w.bounds.height / sc) },
  })));
  const ocrNote = om?.merged
    ? `\n${om.merged} line${om.merged > 1 ? 's' : ''} marked [ocr] ${om.merged > 1 ? 'were' : 'was'} read from the screen: the accessibility tree has no content there, so controls in those rows (switches, buttons) aren't listed. tap(text=…) works on [ocr] text; for a control next to it, take a screenshot.`
    : om?.error
      ? `\nThe accessibility tree looks incomplete here (${om.regions.length} empty area${om.regions.length > 1 ? 's' : ''}) and OCR failed (${om.error.split('\n')[0].slice(0, 160)}); take a screenshot to see it.`
      : '';

  const headTail = (elemClause: string) =>
    `coordinates in ${space}. ${elemClause}`
    + (cutSome ? ' Long texts are cut (…): full_text=true shows them whole.' : '')
    + (warnings.length ? '\n' + warnings.join('\n') : '')
    + ocrNote
    + (over ? `\n${over} (not in this list)` : '');

  if (mode === 'action') {
    const tail = headTail(`${total} elements.`);
    const prefix = `UI of ${d.name} via ${tree.source}; obs=#${obsCount} hash=${HASH_PLACEHOLDER}${tree.snapshotId ? ` snapshot=${tree.snapshotId}` : ''}; `;
    const head = `${prefix}${tail}`;
    const stablePrefix = `UI via ${tree.source}; `;

    if (!lines.length) {
      const emptyFoot = `… truncated (${maxChars} char limit); call get_ui for the full tree.`;
      const rawOut = `${head}\nNo UI elements found — take a screenshot to see the screen.`;
      const capped = capActionBlock(rawOut, maxChars, emptyFoot);
      const stableOut = capped.capped
        ? `${stablePrefix}${capped.text.slice(prefix.length)}`
        : `${stablePrefix}${tail}\nNo UI elements found — take a screenshot to see the screen.`;
      const hash = outlineHash(stableOut);
      // An empty screen has no refs: clear any prior snapshot binding so stale refs can never resolve.
      writeObs(ctx, d.id, { hash, snapshot: undefined, delivered: false });

      if (prevHash && prevHash === hash) {
        const rawUnchanged = [
          `Screen unchanged (obs=#${obsCount}, hash=${hash}${tree.snapshotId ? `, snapshot=${tree.snapshotId}` : ''}).`,
          ...warnings,
        ].join('\n');
        const cappedUnchanged = capActionBlock(rawUnchanged, maxChars, emptyFoot);
        if (baseline?.hash) {
          recordDependent(ctx, d.id, baseline, cappedUnchanged.text, capped.text.replace(HASH_PLACEHOLDER, hash),
            { hash, snapshot: undefined, delivered: false, outline: { lines: [] } });
        }
        return { text: cappedUnchanged.text, hash, obsCount, unchanged: true, totalElements: 0, shownElements: 0, truncated: cappedUnchanged.capped };
      }
      writeObs(ctx, d.id, { outline: { lines: [] } });
      return { text: capped.text.replace(HASH_PLACEHOLDER, hash), hash, obsCount, unchanged: false, totalElements: 0, shownElements: 0, truncated: capped.capped };
    }

    let elementCapped = total > lines.length;
    let charCapped = false;
    let kept = lines;
    const footerFor = (shown: number, reasons: string[]) =>
      `… truncated: showing ${shown} of ${total} elements (${reasons.join(' / ')}); call get_ui for the full tree.`;

    if (maxChars !== undefined) {
      const build = (arr: string[], trunc: boolean, reasons: string[]) => {
        const parts = [head, ...arr];
        if (trunc) parts.push(footerFor(arr.length, reasons));
        return parts.join('\n');
      };
      const initialReasons = elementCapped ? [`${maxLines} element limit`] : [];
      if (build(kept, elementCapped, initialReasons).length > maxChars) {
        charCapped = true;
        const reasons = [...(elementCapped ? [`${maxLines} element limit`] : []), `${maxChars} char limit`];
        let lo = 0;
        let hi = kept.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (build(kept.slice(0, mid), true, reasons).length <= maxChars) lo = mid;
          else hi = mid - 1;
        }
        kept = kept.slice(0, lo);
      }
    }

    const truncated = elementCapped || charCapped;
    const reasons = [
      ...(elementCapped ? [`${maxLines} element limit`] : []),
      ...(charCapped ? [`${maxChars} char limit`] : []),
    ];
    const foot = truncated ? footerFor(kept.length, reasons) : '';
    const rawOut = [head, ...kept, ...(truncated ? [foot] : [])].join('\n');
    const cappedHead = capActionBlock(rawOut, maxChars, footerFor(0, reasons));
    const finalTemplate = cappedHead.text;
    const stableOut = cappedHead.capped
      ? `${stablePrefix}${finalTemplate.slice(prefix.length)}`
      : [`${stablePrefix}${tail}`, ...kept, ...(truncated ? [foot] : [])].join('\n');
    const hash = outlineHash(stableOut);

    writeObs(ctx, d.id, { hash });
    const deliveredLines = cappedHead.capped ? [] : kept;
    const binding: Partial<DeviceObs> = deliveredLines.length > 0
      ? { ...(tree.snapshotId ? { snapshot: tree.snapshotId } : {}), delivered: true }
      : { snapshot: undefined, delivered: false };
    const fullText = finalTemplate.replace(HASH_PLACEHOLDER, hash);

    // Action-mode unchanged-screen suppression: equal hashes guarantee identical printed outline by construction.
    if (prevHash && prevHash === hash) {
      writeObs(ctx, d.id, binding);
      const rawUnchanged = [
        `Screen unchanged (obs=#${obsCount}, hash=${hash}${tree.snapshotId ? `, snapshot=${tree.snapshotId}` : ''}).`,
        ...warnings,
      ].join('\n');
      const unchangedFoot = `… truncated (${maxChars} char limit); call get_ui for the full tree.`;
      const cappedUnchanged = capActionBlock(rawUnchanged, maxChars, unchangedFoot);
      if (baseline?.hash) recordDependent(ctx, d.id, baseline, cappedUnchanged.text, fullText, { hash, ...binding, outline: { lines: deliveredLines } });
      return { text: cappedUnchanged.text, hash, obsCount, unchanged: true, totalElements: total, shownElements: 0, truncated: cappedUnchanged.capped };
    }

    writeObs(ctx, d.id, binding);
    writeObs(ctx, d.id, { outline: { lines: deliveredLines } });

    return {
      text: fullText,
      hash,
      obsCount,
      unchanged: false,
      totalElements: total,
      shownElements: deliveredLines.length,
      truncated: truncated || cappedHead.capped,
    };
  }

  // Full `get_ui` mode: preserve existing format + diff semantics, hashing the exact printed outline.
  const elemClause = `${total} elements${total > lines.length ? ` (showing ${lines.length}; raise max_lines)` : ''}.`;
  const tail = headTail(elemClause);
  const stablePrefix = `UI via ${tree.source}; `;

  if (!lines.length) {
    const hash = outlineHash(`${stablePrefix}${tail}\nNo UI elements found — take a screenshot to see the screen.`);
    // An empty screen has no refs: clear any prior snapshot binding so stale refs can never resolve.
    writeObs(ctx, d.id, { hash, snapshot: undefined, delivered: false, outline: { lines: [] } });
    const head = `UI of ${d.name} via ${tree.source}; obs=#${obsCount} hash=${hash}; ${tail}`;
    return { text: `${head}\nNo UI elements found — take a screenshot to see the screen.`, hash, obsCount, unchanged: false, totalElements: 0, shownElements: 0, truncated: false };
  }

  const previous = prev.outline;
  writeObs(ctx, d.id, { ...(tree.snapshotId ? { snapshot: tree.snapshotId } : {}), delivered: true, outline: { lines } });
  const old = new Set(previous?.lines);
  const now = new Set(lines);
  const isDiff = Boolean(opts.diff && previous);
  const shown = isDiff
    ? [
      ...previous!.lines.filter((l) => !now.has(l)).map((l) => `- ${l.replace(/\be\d+\b/, '(removed)')}`),
      ...lines.filter((l) => !old.has(l)).map((l) => `+ ${l}`),
    ]
    : lines;
  const body = `${isDiff ? 'Changes (removed lines cannot be targeted):\n' : ''}${shown.join('\n') || '(unchanged)'}`;
  const hash = outlineHash(`${stablePrefix}${tail}\n${body}`);
  writeObs(ctx, d.id, { hash });

  const render = (h: string, b: string) => `UI of ${d.name} via ${tree.source}; obs=#${obsCount} hash=${h}; ${tail}${tree.snapshotId ? ` snapshot=${tree.snapshotId}` : ''}\n${b}`;
  const fullOut = render(hash, body);
  if (isDiff && baseline?.outline) {
    const plainBody = lines.join('\n');
    const plainHash = outlineHash(`${stablePrefix}${tail}\n${plainBody}`);
    recordDependent(ctx, d.id, baseline, fullOut, render(plainHash, plainBody), {
      ...(tree.snapshotId ? { snapshot: tree.snapshotId } : {}), delivered: true, outline: { lines }, hash: plainHash,
    });
  }
  return { text: fullOut, hash, obsCount, unchanged: false, totalElements: total, shownElements: lines.length, truncated: total > lines.length };
}
