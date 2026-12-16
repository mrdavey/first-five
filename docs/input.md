# Game input and local profiling

The player can press a key, hold a two-key chord, click, scroll, wait, move the pointer or drag. A test that needs both pointer gestures can declare `"requiredInputs": ["move", "drag"]` in the run request. Touch, gamepads and browser commands are unsupported.

## Pointer gestures

A drag starts at `x,y` and releases at `toX,toY`. This example uses the left button.

```json
{"type":"drag","x":0.2,"y":0.4,"toX":0.8,"toY":0.6,"durationMs":300,"samples":12}
```

Use `"type":"move"` for the same path without a button. Each coordinate ranges from 0 to 1, measured from the top left of the recorded viewport. The endpoints must differ. A drag accepts `left`, `middle` or `right`. The runner interpolates a straight path over 1–2,000 ms with 1–60 samples. Chrome can run late, so the runner skips missed intermediate samples and retains the endpoint. The video records what happened.

Before dispatch, the runner checks the current viewport and compares the pixels at both endpoints with the decision frame. A changed target requires a fresh observation. Stop, lost focus or navigation interrupts held input and releases the keys or button. A release during a cancelled drag may still trigger an in-game effect. Inspect the recording when reviewing an interruption.

Switching away from the demonstration window releases held keys and mouse buttons. Demonstrations reduce movement to endpoints, elapsed time and a bounded sample count. A displacement under 2% of a normalized viewport unit counts as a click when a button was pressed. Curved paths and continuous analog movement are outside this representation. In progression mode a practiced player can use a demonstrated duration on a freshly chosen path. After an identical frame, an explorer can vary the duration if visual review selects the same path again. Independent players never receive shared moves.

## Compare workers

Run the short check with installed Chrome and Playwright FFmpeg.

```sh
node --test --test-name-pattern='seeded drag campaigns' tests/runner/chrome.integration.ts
```

Set `FIRST_FIVE_LONG_PROFILE=1` for 30 layouts per setting. The same seed sequence runs with one worker, a two-worker ceiling and Auto. The test uses a deterministic player, local Chrome, SQLite and real recordings. It verifies the visible goal and reopens the replay references for every attempt. To play manually, start `node tests/fixtures/server.mjs` and open [the drag fixture](http://127.0.0.1:4173/drag?seed=1).

Compare reach and p95 observation-to-input latency together. Sample the first applied non-wait input per decision, with local rules separate from model decisions. The deterministic player measures runner overhead. It cannot predict live inference speed or quality.

Recent stage timings retain up to 120 samples per stage. Capture, local OCR when used, controller queueing, model generation, target checks, dispatch including holds, checkpoint writes and recording finalization are separate. Finalization includes outstanding input, final evidence and context shutdown. A checkpoint cannot include its own write duration. Host memory covers the whole machine. Runner RSS covers the Node process. Both peaks come from periodic samples. Evidence bytes cover frames and videos whose sizes are known at that checkpoint. Older runs with missing sizes have no total.
