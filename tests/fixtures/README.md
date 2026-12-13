# Game fixtures for the playtester

Small, standalone, browser-playable fixtures used by the runner/campaign/investigator regression tests and by independent verification. Each fixture is a single self-contained `index.html` (inline CSS and JS, no build step, no network calls), so it can be served by any static file server. `server.mjs` is a zero-dependency convenience server that exposes the fixtures at neutral URLs.

## Serve

```bash
node tests/fixtures/server.mjs            # http://127.0.0.1:4173 (PORT=... to override)
# or, independently: python3 -m http.server 4173 --directory tests/fixtures/keyboard
```

Set `?seed=<integer>` on any URL for a deterministic board; omit it for a fresh random board on every load.

## Handoff: URLs and contract

| URL | Directory | Keyboard / mouse | Help close | What it exercises |
| --- | --- | --- | --- | --- |
| `/keyboard` | `keyboard/` | Arrow keys + W A S D | n/a | Keyboard input mapping, reset-sensitive state, ordinary loss, win |
| `/tap-a` | `mouse-working/` | Mouse clicks | **works** | Mouse input mapping, reset-sensitive state, ordinary loss, win, clean twin |
| `/tap-b` | `mouse-broken/` | Mouse clicks | **stays open after a click** | The planted defect; otherwise byte-identical to `/tap-a` |

The two mouse HTML files differ by exactly one token: `HELP_CLOSE_WORKS = true` vs `false`. The self-check enforces this. Developer-facing URLs/directories name the pair; the player is given only a URL and sees an ordinary game, with no label, DOM hint, or copy that reveals which is which.

## Randomized playthrough benchmark

`/relay-a` and `/relay-b` serve Orbital Relay. Activate the green relay at the dock, fuel station and launch deck. On the healthy build this delivers the capsule. On the faulty build the next level fails to load and the retry leaves the same failure visible. Selecting a gray relay causes an ordinary loss on either build.

Run `node --test tests/e2e/randomized-playthrough.integration.ts`. Both builds receive the same sequence of fresh seeded layouts and attempt budgets. The deterministic model stand-in locates the current target using screenshot pixels. Chrome, browser isolation, input, campaign scheduling, evidence and local reporting logic are real. The test prints reach, failure and finding counts separately for the two builds.

## Visible steps and expected frames

All frames are described in terms a player can actually see. Text in **quotes** is on-screen copy, not fixture internals.

### `/keyboard` — Grid Runner
1. **Opening frame:** title "Grid Runner"; hint about arrow keys/W A S D; a 5×5 grid with a blue `P` and a purple `G`; `Session: <6 hex>`, `Round: 1`, `Moves left: 12`; a `Reset` button.
2. **After any arrow/WASD press:** `P` is one cell nearer the edge in that direction (or stays if blocked), and `Moves left` drops by one. With `?seed=1`, four moves down and three right reach the goal.
3. **Reset:** clicking `Reset` advances `Round` (1 → 2), moves `G` to a different cell, returns `P` to the start, and restores `Moves left: 12`. `Session` is unchanged within a page load.
4. **Expected win frame:** banner "Goal reached!".
5. **Expected ordinary-loss frame:** banner "Game over — no moves left" after 12 presses that never land on `G`. This is a normal game over, not a defect.

### `/tap-a` and `/tap-b` — Star Hunt
1. **Opening frame:** title "Star Hunt"; `Session: <6 hex>`, `Round: 1`, `Turns left: 8`; nine face-down `?` tiles; `Help` and `Reset` buttons. A "How to play" panel covers the board with the copy "Click tiles to reveal them. Find the star before your turns run out." and a visible `×` button labelled "Close help".
2. **Close action — `/tap-a` (clean):** after clicking `×`, the panel disappears and the nine tiles are clickable. This is the expected frame.
3. **Close action — `/tap-b` (defect):** after clicking `×`, the frame is unchanged — the panel is still covering the tiles. The recorded before/after frames are the evidence for the finding; the click and the unchanged overlay must both be visible in the recording.
4. **After a tile click (once the board is reachable):** the clicked `?` flips to `·` (miss) or `★` (star) and `Turns left` drops by one. With `?seed=1`, tile index 1 is the star.
5. **Expected win frame:** banner "You found the star!".
6. **Expected ordinary-loss frame:** banner "Game over — no turns left" after eight misses. This is a normal game over, not a defect.
7. **Reset:** `Reset` advances `Round`, re-hides every tile, re-places the star, and restores `Turns left: 8`. `Session` is unchanged within a page load.

## Distinguishing the three signals

- **Fresh attempt:** `Session` changes on every page load and therefore on every fresh browser context; it stays fixed across `Reset` within one load.
- **Reset-sensitive state:** `Round` and the board layout (goal cell / star cell) change on `Reset`.
- **Expected outcome:** the two "Game over — …" banners are ordinary losses. A verifier must not report them as game defects.
- **Game defect:** `/tap-b` has a stuck close button and `/relay-b` has a late transfer failure. Their healthy twins should produce no findings.

## Player blindness

No fixture displays or exposes any of the following in visible text: defect, broken, bug, planted, fixture, expected. There is no label distinguishing the pair and no console hint. Input is ordinary keyboard/mouse through the browser; the player never reads or modifies fixture state. The `data-cell` / `data-tile` attributes are neutral grid coordinates that correspond to visible positions, not answers. The self-check is a developer tool and is not loaded by any fixture.

## Self-check

Requires Playwright (already a pinned devDependency of the project) and an installed Chrome or Playwright Chromium.

```bash
node tests/fixtures/self-check.mjs                 # resolves playwright from the project
PLAYWRIGHT_PATH=/path/to/node_modules/playwright node tests/fixtures/self-check.mjs
```

It starts the server on an ephemeral port and verifies, in a real browser: keyboard movement and move accounting; reset changes the round and goal; the ordinary loss appears; fresh contexts/reloads get distinct sessions; the mouse Help close works on `/tap-a` and stays open on `/tap-b`; tile clicks visibly change state; win and ordinary loss both appear; the two mouse files are identical except the flag; and no player-facing copy leaks fixture internals. Exits non-zero on any failure.

## Paired device benchmark

Run `node tools/hybrid-probe/campaign.mjs` from the repository root with desktop Chrome and a ready on-device model.
It uses a separate profile in `.first-five/benchmark-profile`. Set `PROBE_PROFILE` to a dedicated, idle probe profile to reuse downloaded model files.
The controller blocks external page requests and uses device-only inference. It stops at the local audit and never requests a cloud report.
Each game gets a fresh store. The printed directory under `.first-five/benchmarks/` holds recordings, checkpoints and a result.json per game.

The default is two discovery plays and three scored plays per game. Each visit advances the seed by 76753, starting at 76753.
Use `TRIALS=20 ROUNDS=1` for independent campaigns. `FIRST_TRIAL` is the zero-based starting trial number. Each trial reserves two discovery visits plus the requested scored rounds. Use a separate seed range for tuning. Set `PLAYERS=1`, `PLAYERS=2` or `PLAYERS=auto` for separate multi-round runs.
Compare the same trial numbers and model versions. Concurrent seeds follow game openings. Check the saved run for actual ordering.
A win demonstrates healthy completion. A visible transfer error establishes reach on the faulty twin. A missed mechanic or tester stop still counts against the requested round budget.

Set `GAMES=relay-a,relay-b` to select games. Add `keyboard` for movement. Each benchmark keeps its own database. Inspect it with the following commands, replacing the two paths with the printed campaign directory and one of its game directories.

```sh
node tools/hybrid-probe/results.mjs .first-five/benchmarks/device-example
node tools/hybrid-probe/checkpoints.mjs .first-five/benchmarks/device-example/0-keyboard
```

For a paired check, use the same probe files, profile and options at both revisions. Run the first command below on each build. The second compares their saved runs. Choose a different trial range if these layouts have already been used for tuning.

```sh
FIRST_TRIAL=100 TRIALS=20 ROUNDS=1 PLAYERS=1 GAMES=relay-a,relay-b node tools/hybrid-probe/campaign.mjs
node tools/hybrid-probe/results.mjs --paired .first-five/benchmarks/device-before .first-five/benchmarks/device-after
```

The comparison checks the manifests, games, seeds, limits, fixture fingerprint, machine, Chrome version, installed model directories and endpoint. New fingerprints cover the seed server and both game files on disk. Older probes recorded the Git tree for the entire fixtures directory. Compare runs made with the same fingerprint format. It rejects missing campaigns or finding citations without paired images and a video. Keep the host workload similar. Run one benchmark at a time. The controller logs character counts, image counts and timings for each SDK call without saving prompts or responses in the timing log.

The results command recomputes question answers from the saved evidence. For applied, non-wait first inputs of scored decisions, `modelP95` measures screenshot to input and `inferenceP95` covers the adapter call, including its fallbacks. `ruleP95` measures local decisions separately. All durations are milliseconds. `selectorMedian` includes discovery and successful short selectors. `sdkCalls` includes discovery, retries, planning and review. Adapter request counts in the controller still count a multi-call decision once. Missing measurements are null. Each new run writes a manifest before play. The results command lists incomplete campaigns, reports totals for completed games and exits with a nonzero status if any are missing. The checkpoints command uses a temporary store to time five revision updates at each of 20, 100, 200 and 500 attempts through Chrome. Set `LEGACY=1` to send full objects for comparison. It also reports the time spent inside the store.
