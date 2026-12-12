# First Five reliability and performance plan

Given a game URL, First Five should reach a meaningful mechanic, test it, and show the developer what happened with a replay. When it cannot answer a question, the report should say what remains untested and why.

This is proposed work following the [adaptive playtesting plan](adaptive-playtesting.md). Each numbered item is a separately testable change. Start with **1. Reproduce the failures**, then ship the report and setup fixes before tuning player speed.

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

- [ ] Extend the [paired relay test](../../tests/e2e/randomized-playthrough.integration.ts) and [fixtures](../../tests/fixtures/README.md) with reusable seeded campaigns. Feed deterministic SDK replies through the real adapter for selector tests. Keep the existing pixel-based player as a check on the runner and evidence pipeline.
- [ ] Add an opt-in campaign benchmark using the installed Chrome model and the existing [device probe](../../tools/hybrid-probe/run.mjs) setup. Reproduce the review with seeds `76753 × visit number` starting at one, including discovery, one player, no hints, 14 decisions or 60 seconds per scored play, and zero follow-ups. Keep seeds and expected results out of player inputs.
- [ ] Save a local baseline before changing behavior. Record revision, machine, Chrome and model versions, fixture version, seeds, settings, elapsed time, stop reasons, actions and evidence IDs. Isolate histories between variants. Keep recordings, profiles and credentials outside Git.

**Done when** the harness distinguishes a missed mechanic, a reached failure, a correct finding, a false finding and a tester stop. Capture the current failures as observations. Land each failing regression case with its fix so the main suite stays green.

## Phase B — Make reports trustworthy

Items 2–4 can ship independently after item 1. Use the same evidence rules for live review, saved runs, the local audit and report retries.

### 2. Validate every finding and compute report totals locally

- [ ] In [play-coverage.ts](../../src/investigator/play-coverage.ts) and [investigator.ts](../../src/investigator/investigator.ts), validate every cited event against its applied action, visible target or rule, and paired result. Keep replay ownership checks. Remove the shortcut that treats inclusion in the cloud frame set as proof of a claim.
- [ ] Reject unrelated claims. Keep plausible visual discrepancies as leads until a repeated observation or independent check supports them. Preserve the existing local path for explicit recurring errors. Use the existing bounded correction attempt, then fall back to verified facts if a draft still conflicts.
- [ ] Build the numeric summary from [round-results.ts](../../src/investigator/round-results.ts). Give the model a separate role explaining supported observations. Use the same facts in the detailed report, brief and prior-run comparison.

**Done when** the fabricated shop claim fails with sharing both on and off, a valid citation cannot hide an unrelated second citation, and a three-win draft displays two wins and one loss. The faulty twin still yields a replayable finding. Retry uses the same attempts and comparison.

### 3. Track the answer to each question

- [ ] Give new [scenario records](../../src/contracts/records.ts) an explicit evidence requirement derived from [groundedGoalOptions](../../src/campaign/playthrough.ts). Derive an answer per scenario ID from finished attempts and retain the supporting event and observation IDs. Keep game result, tester stop and question status independent.
- [ ] Require a paired gameplay input for a key trial, a cited visible change for a milestone, and a matching recurrence or verified recovery for a reproduction. Record inconclusive evidence separately. Only an explicit ending question can be answered by an ending alone.
- [ ] Share one evaluator across planning, coverage, [report briefs](../../src/investigator/report-brief.ts) and [review](../../src/controller/RunEvidence.tsx). Keep existing reports readable. For legacy goals with insufficient evidence, show uncertainty.

**Done when** a click-only win leaves Shift untested, a repeated transfer failure answers its reproduction question, and two scenarios with the same wording can have different answers. Reopening and retrying preserve those answers.

### 4. Fail early when private play is unavailable

- [ ] After device preparation in [campaign startup](../../src/campaign/index.ts), check whether visual play has a permitted inference route before opening a game. With sharing off and no ready device, preserve setup and offer a retry from a user gesture. Keep authorized fallback and text-only report retries working.
- [ ] Update the [privacy campaign](../../tests/e2e/campaign.integration.ts) to exercise recovery and the separate sharing-enabled path.

**Done when** unavailable private play opens zero games, spends zero attempts and sends zero screenshots. Retrying after recovery starts discovery once with the original URL and settings.

## Phase C — Improve the player

Use item 3 to measure the effect of each change. Keep fixture names, colors, board geometry and winning strategies out of production code.

### 5. Learn from pointer interactions

- [ ] Carry the selector's `interaction` result from [adapter.ts](../../src/inference/adapter.ts) through [attempt.ts](../../src/campaign/attempt.ts). Resolve gameplay from the current scene, visible target and after-frame. Exclude navigation, retries, stale clicks and hover-only changes.
- [ ] Save a bounded [action lesson](../../src/campaign/exploration.ts) with the original input and paired observations. Reacquire the target on a fresh layout.

**Done when** an actual selector reply produces a cited lesson for a successful relay interaction and a later player receives it. Moving the relay changes where the next player clicks. Menu and retry clicks produce no gameplay lessons.

### 6. Protect the first scored play

- [ ] Keep the first adaptive advance attempt focused on the visible goal. Move unsolicited binding probes into later exploration assignments. Preserve requested controls, demonstrations, recovery and explicit scenario mode.
- [ ] Reserve untried bindings across active assignments. Count coverage only after application with a distinct after-frame. Release a reservation if its player never tested the key.

**Done when** a 12-move baseline spends zero moves on unrelated probes and later players test outstanding controls without duplicating active assignments. A one-round run lists the remaining gaps.

### 7. Recover from ineffective movement

- [ ] Extend [ProgressWatch](../../src/campaign/progression.ts) and [movement checks](../../src/campaign/stall.ts) with recent before/after displacement of the likely player relative to the scene and goal. Separate camera motion, HUD changes and scripted waits. Start with two consecutive ineffective movement inputs as a threshold to test.
- [ ] Suppress the repeated quick move, return to full review and try a different learned action. Recheck the result. With uncertain tracking, request a fresh observation. Keep this recovery signal separate from the stronger evidence required for an obstruction finding.

**Done when** the edge case changes approach before consuming the remaining moves, normal scrolling and animated waits produce no false defect, and paired held-out layouts show improved goal reach. Preserve per-action evidence for two-input decisions.

## Phase D — Reduce time to useful evidence

Measure each change separately against item 1. Use the corrected question evaluator on both sets of saved evidence where possible. Mark incomparable measurements unavailable.

### 8. Instrument the decision path and remove wasted work

- [ ] Extend [local metrics](../../src/controller/metrics.ts) with bounded timing samples for capture, text recognition (OCR), model queue wait, generation, stale-target checks and input dispatch. Report timeouts separately. Count one model request per adapter call and keep per-input timestamps. Measure the instrumented version before changing execution.
- [ ] Apply unambiguous visible retries and predetermined guide steps before model generation. Three scored relay retries spent 8.26 seconds waiting for replies that were discarded. Give local actions explicit provenance in contracts, prompts, metrics and replay. Preserve action limits, cancellation and fresh-target checks.
- [ ] Limit [report frame selection](../../src/investigator/summaries.ts) to complete pairs within `MAX_CLOUD_FRAMES`. Continue past missing files. Leave four-frame motion reviews intact.

**Done when** predetermined actions make zero model requests and retain playable evidence. The healthy relay prompt stays identical with four loaded images instead of 16. Sharing off loads zero cloud images.

### 9. Tune concurrency and local OCR

- [ ] After items 7–8, compare one player, two players and [Auto](../../src/campaign/queue.ts) on paired layouts. Prioritize live decisions over optional reviews. Back off on sustained delay, stale inputs or timeouts. Keep manual concurrency as a ceiling and preserve independent cancellation.
- [ ] In [browser.ts](../../src/runner/browser.ts) and [screen-text.ts](../../src/runner/screen-text.ts), reuse decoded pixels and skip unchanged HUD regions. Give fresh recovery and terminal captures priority. Keep OCR local and bounded. The review measured a 495 ms median across 19 warm OCR samples.

**Done when** timing improves without losing reach, stale targets are skipped, and a busy worker still confirms animated scores from fresh frames. Revert individual optimizations that reduce verified progress.

### 10. Scale storage only if profiling justifies it

- [ ] Measure complete bridge and [checkpoint](../../src/runner/storage.ts) costs at 20, 100, 200 and 500 attempts. Estimate remaining recording space from observed media growth and warn before exhaustion. Keep deletion under user control.
- [ ] If repeated snapshot writes materially delay active play, store finished attempt evidence once and track metadata revisions separately. Test migration on copies and keep a rollback path to the previous reader.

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
