# Handoff: capture and stream performance

Branch `feat/stream-capture-perf`, from `1d5bb41`. Not pushed.

The brief this work was started from (`briefs/phonedock-perf.md`) did not exist on either Mac. The scope came from the
row in `~/Code/STATUS.md` ("PhoneDock capture/stream perf") and the wording of the other performance briefs: measure
first, fix real bottlenecks, no speculative refactors.

## What changed

**iOS Simulator live view** (`src/backends/ios-simulator.ts`, new `src/backends/bgra-frames.ts`). AXe's `mjpeg` mode
takes a full-size screenshot for each frame, compresses it to PNG, decodes it, resizes it and encodes a JPEG, even when
nothing changed. The stream now reads AXe's `bgra` mode (the framebuffer) and encodes changed frames with ffmpeg.

`/stream?maxSize=900&fps=30`, iPhone 17 Pro, iOS 26.5, AXe 1.8.0, old and new daemons alternated on the same Mac:

| | Before | After |
|---|---|---|
| Scrolling, pictures a second | 18.5-19.2 | 29.4-30.1 |
| Scrolling, CPU (daemon + AXe + ffmpeg) | 102-104% of a core | 11-13% |
| Still screen, CPU | 101-103% | 3-4% |
| AXe + ffmpeg memory | 400 MB | 64 MB (the daemon itself grows by about 130 MB while streaming) |
| First picture | 179-244 ms | 178-219 ms |

**`/stream` pacing** (`src/daemon/routes.ts`, all devices). A picture that arrived sooner than `fps` allows was dropped.
If it was the last of a movement, a still screen kept showing the one before. It now waits for its turn. The multipart
boundary follows each picture at once, and a slow client gets the newest picture when it catches up.

## Things to know about AXe's bgra

- Frames have no header. AXe 1.8.0 pads rows to 64 bytes; its current source says later versions pack them. The layout is
  detected from the byte count and the pixels (opaque inside, zero padding).
- AXe 1.8.0 writes its first two frames at the same time, mixed together in 64 KB pieces. They are dropped.
- The old `mjpeg` path is still used without ffmpeg, on two-display simulators (iPhone Duo), and when bgra shows nothing
  usable within 5 s.

## Verified

- `npx tsc --noEmit -p .`, and all tests in two shards.
- Real simulators: iPhone 17 Pro portrait, landscape, repeated rotation and full size; iPad Pro 11-inch landscape (before
  the final layout check was added); iPhone Duo uses the old path. No child processes left after the last viewer.
- An AXe without `bgra` and one that sends random bytes both fall back.
- Headless Chrome shows the final picture of a still screen.
- Android 14 emulator `/stream`: no change in speed (six alternating pairs).
- Codex review: three High findings, all fixed, two with tests. The third (a retry after AXe fails to spawn) is fixed by
  invalidating the stream's generation in `end()` and has no test.

Not run: the Mac app itself, a physical phone, an Intel Mac.

## Measured and left alone

- Android `/video`: about 59 fps at 2% daemon CPU.
- Android screenshots as raw pixels instead of PNG: slower (824 ms against 301 ms).
- `simctl` without `xcrun`: no difference (405 ms against 411 ms).

## Next

The Mac app asks for a simulator frame every 75 ms (`app/Sources/PhoneDock/FrameLoop.swift:151`), about 13 a second, so in
the app this change saves CPU but does not look smoother. `/frame` also starts its stream at 15 fps. Raising both to 30 is
now affordable; it needs a check in the real app.

## Noticed

`fetch` in Homebrew Node 26.7.0 stalled for up to 28 s on requests the daemon answers in 1-3 ms. Both old and new daemons
showed it; Node 24.11.0 (bundled in the app) and Node 26's `http` module did not. It can affect source installs that run
the CLI or SDK on Node 26.7.
