# First Five reliability and performance plan

Given a game URL, First Five should reach a meaningful mechanic, test it, and show the developer what happened with a replay. When it cannot answer a question, the report should say what remains untested and why.

This follows the [adaptive playtesting plan](adaptive-playtesting.md). Checked items track implementation. Release checks remain separate.

## Device benchmarks · 14 December 2026

The [larger benchmark report](../verification/play-latency-2026-12-14.md) covers 40 paired relay campaigns, all five keyboard goal positions and three 20-round Auto runs. The updated player reached both relay variants 20/20 times and the local audit found all 20 planted failures with no false findings. Pooled model-driven input p95 fell 40% for the relays and 31% for independent keyboard play. The healthy relay alone and sustained Auto play missed the proposed 25% speed target. The final Auto run reached the keyboard goal 19/20 times. Live cloud quality, broader games and human agreement remain open.

The latest local checks passed across 290 distinct tests and seven fixture checks, including the Chrome audio case. TypeScript, lint and the production build passed. A browser test interrupted by a development server reload passed in isolation. The build warned about a 653 kB JavaScript chunk before gzip.

## Implementation and measurements · 13 December 2026

The [local benchmark guide](../../tests/fixtures/README.md#paired-device-benchmark) describes how to reproduce the runs. The paired harness and CI checks landed in `0b4756b`, report and setup checks in `fccebb3`, and player changes in `d64badc`. The measurements below compare the original player at `cb21ede` with the working build based on `d64badc`, including the local travel and retry rules. These were development runs. Later changes tightened evidence matching and added timeout counts.

Each row covers one player, two discovery plays and three scored rounds per game. Both runs used the same visit seeds on an M1 Max, Chrome 159.0.8154.58 and device model 2025.8.8.1141. The endpoint was the checkpoint after local play. The local audit checked the findings. Both runs detected the planted error with no false findings, stale actions or tester stops in the nine scored rounds. Decision timeout counts were unavailable. The same evaluator recomputed question counts from each saved history. Earlier records have less evidence.

| Local run | Healthy wins | Fault reached | Keyboard wins | Verified questions / active time | Questions/min | Model p95 | Local rule p95 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Baseline · `device-beDi1L` | 2/3 | 3/3 | 0/3 | 2 / 248.4 s | 0.48 | 3,112 ms (57 inputs) | No samples |
| Updated · `device-pdk2nK` | 2/3 | 3/3 | 2/3 | 7 / 293.6 s | 1.43 | 5,433 ms (41 inputs) | 351 ms (11 inputs) |

The updated run took longer and missed the latency target. Host load varied substantially. These small samples cannot establish a speed improvement or a preferred concurrency setting. The three local retries on the faulty twin took at most 57 ms each from frame to input. Each faulty campaign retained six citations, two per scored play.

The two-player run (`device-W4BeRR`) had 3/3 healthy wins and reached the failure 3/3 times. Its keyboard campaign timed out during discovery. A separate keyboard retry (`device-NmdWMy`) finished with one win, one time limit and one model error. Four decisions timed out across discovery and scored play. Five model inputs had a p95 of 17,570 ms. Four local rule inputs had a p95 of 346 ms. The retry answered two questions in 297.5 s. Both discovery attempts reached the time limit. Exclude the interrupted run from rate comparisons. The manual queue now stays at one player after a solo timeout or model or browser failure.

Auto (`device-7AiD71`) won 3/3 healthy rounds and 1/3 keyboard rounds. It reached the planted failure in 2/3 rounds and produced one finding with four citations. The other relay round was a loss. Both remaining keyboard rounds hit the time limit. Across nine scored rounds the local audit found no false findings or stale inputs. One decision timed out during the campaign. Auto answered six questions in 651.1 s (0.55 per minute). Model p95 was 18,025 ms across 26 inputs. Rule p95 was 1,001 ms across ten inputs.

The benchmark made no live cloud requests. All 22 finding citations across the original, updated, two-player and Auto relay campaigns resolved to applied inputs with paired screenshots and recorded video.

### Local verification

TypeScript, lint, the production build and seven fixture checks passed. Across the integrated checks and targeted reruns, 278 of 279 tests passed. The Chrome demonstration audio test timed out waiting for playback to end. In a standalone Chrome page the audio clock stayed at 5.3 ms for over 11 seconds despite reporting a running context. Retest on a host with functioning audio before release. The production build also reported a 649 kB JavaScript chunk before gzip.

### Checkpoint cost

Median milliseconds for five complete Chrome-to-store updates after an initial write, with 12 actions per finished attempt. The test changes the revision and reuses unchanged evidence. A first save and edits to earlier attempts still send the full changed records.

| Finished attempts | Original full objects | JSON with unchanged attempt IDs |
| --- | --- | --- |
| 20 | 68.2 | 6.5 |
| 100 | 286.9 | 16.4 |
| 200 | 566.5 | 28.1 |
| 500 | 1,426.6 | 70.9 |

SQLite writes took about 3 ms at 20 attempts and 47 ms at 500. The bridge accounted for most of the original cost. Keep the existing database schema and atomic writes. Revisit storage if profiling a real campaign shows that writes still delay play.

### Release status

Keep the current Auto default. The 20 independent held-out campaigns per twin, controlled cold and warm timings, live cloud evaluation and comparison with human playtest notes remain open. Deterministic Chrome checks use model stand-ins. The device benchmark keeps images local and ends before cloud reporting or cloud follow-ups.

## Starting evidence

The 12 December 2026 review used revision `ce2f824`. The full verification suite passed. A separate on-device run used two discovery plays and three scored rounds per fixture. The local audit evaluated those runs. Live cloud report quality remains unmeasured.

| Observation | What the implementation must address |
| --- | --- |
| The player reached the faulty relay transfer in 3/3 rounds. The healthy twin had two wins, one loss and no findings. | Preserve the six citations for the repeated failure and keep ordinary losses out of findings. |
| A simulated report attached a fictional shop dialog to a valid relay click. A second draft claimed three wins. Both passed validation. | Check what each citation supports and compute totals from saved facts. |
| All 21 scored clicks across the relay twins were classified as `other`. None yielded an action lesson. | Exercise the production control selector through the campaign. |
| Grid Runner ended in three losses. Key tests replaced 6/12 baseline moves. In another round the player pressed right eight more times at the edge. | Protect the baseline and detect ineffective moves despite a changing counter. |
| A simulated device failure with sharing off produced 22 attempts and zero inputs. | Stop during setup and let the user retry. |
| Two older 20-round campaigns had 12 decision timeouts. Inference accounted for 77–80% of sampled frame-to-input delay. | Measure the current build under matched conditions. The older runs used different settings and queue code. |

## Phase A — Establish the baseline

### 1. Reproduce the failures

- [x] Extend the [paired relay test](../../tests/e2e/randomized-playthrough.integration.ts) and [fixtures](../../tests/fixtures/README.md) with reusable seeded campaigns. Feed deterministic SDK replies through the real adapter for selector tests. Keep the existing pixel-based player as a check on the runner and evidence pipeline.
- [x] Add an opt-in campaign benchmark using the installed Chrome model and the existing [device probe](../../tools/hybrid-probe/run.mjs) setup. Reproduce the review with seeds `76753 × visit number` starting at one, including discovery, one player, no hints, 14 decisions or 60 seconds per scored play, and zero follow-ups. Keep seeds and expected results out of player inputs.
- [x] Save a local baseline before changing behavior. Record revision, machine, Chrome and model versions, fixture version, seeds, settings, elapsed time, stop reasons, actions and evidence IDs. Isolate histories between variants. Keep recordings, profiles and credentials outside Git.

**Done when** the harness distinguishes a missed mechanic, a reached failure, a correct finding, a false finding and a tester stop. Capture the current failures as observations. Land each failing regression case with its fix so the main suite stays green.

## Phase B — Make reports trustworthy

Items 2–4 can ship independently after item 1. Use the same evidence rules for live review, saved runs, the local audit and report retries.

### 2. Validate every finding and compute report totals locally

- [x] In [play-coverage.ts](../../src/investigator/play-coverage.ts) and [investigator.ts](../../src/investigator/investigator.ts), validate every cited event against its applied action, visible target or rule, and paired result. Keep replay ownership checks. Remove the shortcut that treats inclusion in the cloud frame set as proof of a claim.
- [x] Reject unrelated claims. Keep plausible visual discrepancies as leads until a repeated observation or independent check supports them. Preserve the existing local path for explicit recurring errors. Use the existing bounded correction attempt, then fall back to verified facts if a draft still conflicts.
- [x] Build the numeric summary from [round-results.ts](../../src/investigator/round-results.ts). Give the model a separate role explaining supported observations. Use the same facts in the detailed report, brief and prior-run comparison.

**Done when** the fabricated shop claim fails with sharing both on and off, a valid citation cannot hide an unrelated second citation, and a three-win draft displays two wins and one loss. The faulty twin still yields a replayable finding. Retry uses the same attempts and comparison.

### 3. Track the answer to each question

- [x] Give new [scenario records](../../src/contracts/records.ts) an explicit evidence requirement derived from [groundedGoalOptions](../../src/campaign/playthrough.ts). Derive an answer per scenario ID from finished attempts and retain the supporting event and observation IDs. Keep game result, tester stop and question status independent.
- [x] Require a paired gameplay input for a key trial, a cited visible change for a milestone, and a matching recurrence or verified recovery for a reproduction. Record inconclusive evidence separately. Only an explicit ending question can be answered by an ending alone.
- [x] Share one evaluator across planning, coverage, [report briefs](../../src/investigator/report-brief.ts) and [review](../../src/controller/RunEvidence.tsx). Keep existing reports readable. For legacy goals with insufficient evidence, show uncertainty.

**Done when** a click-only win leaves Shift untested, a repeated transfer failure answers its reproduction question, and two scenarios with the same wording can have different answers. Reopening and retrying preserve those answers.

### 4. Fail early when private play is unavailable

- [x] After device preparation in [campaign startup](../../src/campaign/index.ts), check whether visual play has a permitted inference route before opening a game. With sharing off and no ready device, preserve setup and offer a retry from a user gesture. Keep authorized fallback and text-only report retries working.
- [x] Update the [privacy campaign](../../tests/e2e/campaign.integration.ts) to exercise recovery and the separate sharing-enabled path.

**Done when** unavailable private play opens zero games, spends zero attempts and sends zero screenshots. Retrying after recovery starts discovery once with the original URL and settings.

## Phase C — Improve the player

Use item 3 to measure the effect of each change. Keep fixture names, colors, board geometry and winning strategies out of production code.

### 5. Learn from pointer interactions

- [x] Carry the selector's `interaction` result from [adapter.ts](../../src/inference/adapter.ts) through [attempt.ts](../../src/campaign/attempt.ts). Resolve gameplay from the current scene, visible target and after-frame. Exclude navigation, retries, stale clicks and hover-only changes.
- [x] Save a bounded [action lesson](../../src/campaign/exploration.ts) with the original input and paired observations. Reacquire the target on a fresh layout.

**Done when** an actual selector reply produces a cited lesson for a successful relay interaction and a later player receives it. Moving the relay changes where the next player clicks. Menu and retry clicks produce no gameplay lessons.

### 6. Protect the first scored play

- [x] Keep the first adaptive advance attempt focused on the visible goal. Move unsolicited binding probes into later exploration assignments. Preserve requested controls, demonstrations, recovery and explicit scenario mode.
- [x] Reserve untried bindings across active assignments. Count coverage only after application with a distinct after-frame. Release a reservation if its player never tested the key.

**Done when** a 12-move baseline spends zero moves on unrelated probes and later players test outstanding controls without duplicating active assignments. A one-round run lists the remaining gaps.

### 7. Recover from ineffective movement

- [x] Extend [ProgressWatch](../../src/campaign/progression.ts) and [movement checks](../../src/campaign/stall.ts) with recent before/after displacement of the likely player relative to the scene and goal. Separate camera motion, HUD changes and scripted waits. Start with two consecutive ineffective movement inputs as a threshold to test.
- [x] Suppress the repeated quick move, return to full review and try a different learned action. Recheck the result. With uncertain tracking, request a fresh observation. Keep this recovery signal separate from the stronger evidence required for an obstruction finding.

**Done when** the edge case changes approach before consuming the remaining moves, normal scrolling and animated waits produce no false defect, and paired held-out layouts show improved goal reach. Preserve per-action evidence for two-input decisions.

## Phase D — Reduce time to useful evidence

Measure each change separately against item 1. Use the corrected question evaluator on both sets of saved evidence where possible. Mark incomparable measurements unavailable.

### 8. Instrument the decision path and remove wasted work

- [x] Extend [local metrics](../../src/controller/metrics.ts) with bounded timing samples for capture, text recognition (OCR), model queue wait, generation, stale-target checks and input dispatch. Report timeouts separately. Count one model request per adapter call and keep per-input timestamps. Measure the instrumented version before changing execution.
- [x] Apply unambiguous visible retries and predetermined guide steps before model generation. Three scored relay retries spent 8.26 seconds waiting for replies that were discarded. Give local actions explicit provenance in contracts, prompts, metrics and replay. Preserve action limits, cancellation and fresh-target checks.
- [x] Limit [report frame selection](../../src/investigator/summaries.ts) to complete pairs within `MAX_CLOUD_FRAMES`. Continue past missing files. Leave four-frame motion reviews intact.

**Done when** predetermined actions make zero model requests and retain playable evidence. The healthy relay prompt stays identical with four loaded images instead of 16. Sharing off loads zero cloud images.

### 9. Tune concurrency and local OCR

- [x] After items 7–8, compare one player, two players and [Auto](../../src/campaign/queue.ts) on paired layouts. Prioritize live decisions over optional reviews. Back off on sustained delay, stale inputs or timeouts. Keep manual concurrency as a ceiling and preserve independent cancellation.
- [x] In [browser.ts](../../src/runner/browser.ts) and [screen-text.ts](../../src/runner/screen-text.ts), reuse decoded pixels and skip unchanged HUD regions. Give fresh recovery and terminal captures priority. Keep OCR local and bounded. The review measured a 495 ms median across 19 warm OCR samples.

**Done when** timing improves without losing reach, stale targets are skipped, and a busy worker still confirms animated scores from fresh frames. Revert individual optimizations that reduce verified progress.

### 10. Scale storage only if profiling justifies it

- [x] Measure complete bridge and [checkpoint](../../src/runner/storage.ts) costs at 20, 100, 200 and 500 attempts. Estimate remaining recording space from observed media growth and warn before exhaustion. Keep deletion under user control.
- Deferred after profiling. If repeated snapshot writes materially delay active play, store finished attempt evidence once and track metadata revisions separately. Test migration on copies and keep a rollback path to the previous reader.

**Done when** the default workload stays responsive, concurrent finishes merge correctly, and interrupted writes, reopening, report retries and deletion preserve evidence ownership and shared lessons. Defer the schema change if the measured gain is negligible.

## Phase E — Decide whether to release

Measure **verified questions per minute**. Divide distinct questions answered with replay evidence by active run minutes. Count the same question once across repeats and retries, using the target, required effect and test conditions to identify it. Keep individual scenario answers for inspection. Include discovery and failed attempts in elapsed time. Report local play and full cloud campaigns separately, with the measurement endpoint recorded.

Use a fixed machine, identical budgets and the same model versions. For each twin, run 20 independent campaigns with one held-out scored layout each. Match layouts across builds and allow the same follow-up budget for confirmation. Record whether the scored player reached the mechanic and whether the final report correctly identified the issue. Run separate multi-round campaigns for learning, player styles and concurrency. Compare cold starts separately from warm play.

Record raw counts with each rate. Calibrate these proposed thresholds against the baseline.

| Measure | Proposed acceptance check |
| --- | --- |
| Report integrity | Reject every seeded false claim. All retained citations resolve to the relevant action and media. Zero contradictory totals. |
| Mechanic reach | Reach the target mechanic on at least 18/20 layouts per variant. Count tester stops and missed mechanics in the denominator. |
| Defect detection | Correctly identify at least 90% of reached planted failures. Count each affected campaign once, regardless of follow-ups or citation count. Report zero confirmed defects on healthy controls. |
| Navigation | Improve held-out keyboard goal reach and reduce ineffective repeats. Include moving targets, timed play, canvas controls, misleading menus and silent failures. |
| Speed and stability | Reduce 95th-percentile input delay by at least 25% without lowering reach or verified questions per minute. Keep model and browser stops below 5% of scored attempts. |

For input delay, sample the first event of each scored decision only when it was applied and was not a wait. Show rule-based and model decisions separately. Count stale actions and timed-out decisions alongside the latency distribution. Treat missing measurements or a zero denominator as unavailable.

### Verification and rollout

- Update [shared contracts](../../src/contracts/index.ts), validators, examples and contract tests together. Exercise older checkpoints, opt-out, Stop, early reports and retry without replaying completed attempts. Honor the saved frame-sharing setting. Keep videos and telemetry local.
- Run the affected Node tests for each item. Use `node --test tests/e2e/randomized-playthrough.integration.ts` for the paired relay check and `npm run verify` for integrated validation. Check changed controller flows in Chrome at desktop and mobile sizes, including keyboard navigation, error and recovery states.
- Keep [CI](../../.github/workflows/ci.yml) on `npm run verify:ci`. Add the missing deterministic browser checks on a compatible Chrome runner without repeating the unit suite. Keep live device and authorized cloud evaluations separate. Record unavailable checks explicitly.
- Before release, compare a sample of held-out replays and findings with human playtest notes. Investigate disagreements and add regressions for reproducible misses. Record results by revision and retain the last verified behavior if a change fails its acceptance check.
