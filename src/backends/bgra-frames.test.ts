import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BgraFrames, bgraLayouts, type BgraLayout } from './bgra-frames.ts';

const pause = () => new Promise((r) => setTimeout(r, 30));
/** A w×h picture of one shade: opaque pixels, zero padding. */
function picture(w: number, h: number, l: BgraLayout, shade: number): Buffer {
  const b = Buffer.alloc(l.size);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b.writeUInt32LE((0xff000000 | shade) >>> 0, y * l.stride + x * 4);
  return b;
}
function reader(w: number, h: number) {
  const got: { shade: number; bytes: number; stride: number }[] = []; let unknown = 0;
  const f = new BgraFrames(w, h, (px, stride) => got.push({ shade: px[0], bytes: px.length, stride }), () => { unknown++; f.stop(); });
  return { f, got, unknown: () => unknown };
}

test('the sizes AXe 1.8.0 sends for a 1206x2622 screen', () => {
  assert.equal(bgraLayouts(331, 721)[0].size, 969_024);      // --scale 0.275
  assert.equal(bgraLayouts(471, 1025)[0].size, 1_968_000);   // --scale 0.391
  assert.equal(bgraLayouts(1206, 2622)[1].size, 12_763_136); // --scale 1
});

const W = 331, H = 72;   // 1324 bytes a row, 1344 padded
for (const [name, i] of [['padded', 0], ['page-rounded', 1], ['packed', 2]] as const) {
  test(`${name} rows: finds the layout, joins split frames, drops the mixed first two and repeats`, async () => {
    const l = bgraLayouts(W, H)[i]; const pic = (shade: number) => picture(W, H, l, shade);
    const { f, got } = reader(W, H);
    f.push(Buffer.alloc(2 * l.size, 7)); await pause();
    f.push(pic(1).subarray(0, 1000)); await pause();
    assert.equal(got.length, 0, 'the first two are not pictures, and a pause inside a frame is not the end of one');
    f.push(pic(1).subarray(1000)); await pause();
    f.push(pic(1)); f.push(pic(1));
    f.push(Buffer.concat([pic(2), pic(3).subarray(0, 10)]));
    f.push(pic(3).subarray(10));
    f.push(pic(1));
    assert.deepEqual(got, [1, 2, 3, 1].map((shade) => ({ shade, bytes: l.stride * H, stride: l.stride })));
  });
}

test('a pause inside a frame where another layout happens to divide the bytes does not fool it', async () => {
  const w = 472, h = 1024; const [padded, , packed] = bgraLayouts(w, h);
  const all = Buffer.concat([1, 2, 3, 4, 5, 6].map((s) => picture(w, h, padded, s)));
  const at = 3 * packed.size;   // three packed frames, partway into the third padded one
  assert.notEqual(at % padded.size, 0);
  const { f, got } = reader(w, h);
  f.push(all.subarray(0, at)); await pause();
  f.push(all.subarray(at)); await pause();
  assert.deepEqual(got.map((g) => [g.shade, g.stride]), [3, 4, 5, 6].map((s) => [s, padded.stride]));
});

test('an unknown layout gives nothing and says so instead of buffering on', async () => {
  const { f, got, unknown } = reader(W, H);
  f.push(Buffer.alloc(1234, 1)); await pause();
  for (let i = 0; i < 20 && !unknown(); i++) f.push(Buffer.alloc(bgraLayouts(W, H)[1].size, 255));
  assert.equal(unknown(), 1);
  assert.equal(got.length, 0);
});
