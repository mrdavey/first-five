# On-device play benchmarks · 14 December 2026

The updated player reached the relay transfer in 40 of 40 scored layouts. The baseline reached it in 35. The local audit caught every reached failure on both builds. The main time saving came from making fewer requests. First Five still needs a full visual decision for unfamiliar scenes. Over 20 keyboard rounds with automatic concurrency, the final player won 19 and verified ten distinct questions. Slow concurrent calls remain the largest measured input delay.

## Independent relay campaigns

Each build played 20 healthy and 20 faulty campaigns, each with two discovery plays, one scored round and a fresh store. Both builds used the same visit seeds. The healthy game requires a successful delivery. The faulty one displays a load error after the last transfer. A wrong click causes an ordinary loss on either build.

| Measure | Baseline | Updated |
| --- | ---: | ---: |
| Healthy deliveries | 17/20 | 20/20 |
| Faulty transfers reached | 18/20 | 20/20 |
| Correct findings per reached faulty campaign | 18/18 | 20/20 |
| False findings on healthy controls | 0/20 | 0/20 |
| Finding citations with paired frames and video | 36/36 | 40/40 |
| Scored model inputs sampled | 121 | 41 |
| Median model time | 1,252 ms | 768 ms |
| 95th-percentile model time | 1,472 ms | 854 ms |
| Median screenshot to model-driven input | 1,354 ms | 849 ms |
| 95th-percentile screenshot to model-driven input | 1,573 ms | 940 ms |
| Scored local inputs sampled | 18 | 99 |
| 95th-percentile screenshot to local input | 75 ms | 83 ms |
| SDK calls including discovery and reviews | 434 | 147 |
| Active time across 40 campaigns | 751.2 s | 235.9 s |
| Verified questions per minute | 39 in 12.52 min · 3.12/min | 40 in 3.93 min · 10.18/min |

The updated build finished 39 of the 40 matched campaigns faster. Neither build had a scored tester stop, stale input or decision timeout in this sample. The pooled input p95 improved 40%. The healthy subset improved 18% (1,570 to 1,294 ms), below the proposed 25% target. The faulty subset improved 42% (1,593 to 923 ms). One disagreement between the compact selector and the current frame triggered a full visual check. That input took 3,696 ms and is included.

An offline check sampled the dominant color around each applied gameplay click in the saved screenshot. Seven of 121 baseline clicks missed the green control. All 120 updated clicks landed on green, including the 79 local repeats. Recovery clicks were counted separately. Every cited failure had the expected load error on its after-frame.

## Keyboard navigation

The keyboard fixture has five possible goal positions. Each build used one independent campaign per position, with a fresh history and two discovery plays. The same positions were used to investigate tracking, so this measures a regression fix on known layouts. It does not establish general navigation accuracy.

The first revision still lost on two positions. On those boards, a single distant sample of blue stretched the estimated player marker across much of the board. The runner now requires a same-color neighbor for each sampled point. Two plausible player markers still force visual review. Filtering isolated points recovered both positions without changing the games.

| Measure | Baseline | First revision | With marker fix | With shorter reviews |
| --- | ---: | ---: | ---: | ---: |
| Goals reached | 3/5 | 3/5 | 5/5 | 5/5 |
| Active seconds | 462.6 | 294.2 | 133.6 | 113.0 |
| SDK calls | 138 | 95 | 46 | 46 |
| Scored model inputs | 33 | 31 | 12 | 12 |
| Model median | 2,658 ms | 2,651 ms | 2,371 ms | 1,555 ms |
| Model p95 | 3,292 ms | 3,055 ms | 3,217 ms | 2,313 ms |
| Screenshot to model-driven input p95 | 3,417 ms | 3,106 ms | 3,271 ms | 2,368 ms |
| Local inputs and p95 | 12 · 345 ms | 10 · 343 ms | 18 · 343 ms | 18 · 344 ms |
| Verified questions per minute | 5 · 0.65/min | 4 · 0.82/min | 5 · 2.25/min | 5 · 2.65/min |

The last two columns isolate the shorter review on a single player. Both used 15 opening choices, 21 visual decisions, five planning calls and five binding reviews across all plays. The visual decisions still used full screenshots. Their median response fell from 312 to 108 characters and median SDK time fell from 2,512 to 1,625 ms. The shorter review improved all five campaign times. The scored model-driven input p95 fell 28%. With only 12 samples, this percentile is the slowest recorded input.

The baseline used all ten decisions on every discovery play. The final version won all ten discovery plays. In the scored replays, nine of 42 trackable key presses left the player stationary on the baseline and three repeated the same ineffective key. All 25 trackable moves on the updated build moved the player. The five final moves ended the game and no longer showed separate markers. No scored run in this table had a tester stop, stale action or decision timeout.

Median one-minute host load at campaign start was 131.8 for the baseline, 4.7 after the marker fix and 6.5 for the shorter reviews. The baseline was under unusually high load. The full time difference cannot be attributed to code changes alone.

## Sustained keyboard play

Each Auto run used two discovery plays and 20 scored rounds with shared lessons. The same seed sequence repeated the five possible goal positions four times. The planner could change the questions and the order in which concurrent players opened the game. These are workload comparisons. There was no matching 20-round run on `daf3e21`.

| Measure | Marker fix | Short reviews and longer backoff | With control priority |
| --- | ---: | ---: | ---: |
| Wins | 20/20 | 20/20 | 19/20 |
| Peak players | 3 | 2 | 2 |
| Active seconds | 302.9 | 278.7 | 254.4 |
| SDK calls | 104 | 103 | 100 |
| Model inputs | 64 | 61 | 59 |
| Model median | 3,291 ms | 2,558 ms | 2,421 ms |
| Model p95 | 6,213 ms | 4,934 ms | 5,247 ms |
| Screenshot to model-driven input p95 | 6,272 ms | 4,992 ms | 5,294 ms |
| Local inputs and p95 | 78 · 342 ms | 74 · 343 ms | 67 · 343 ms |
| Distinct verified questions | 11 | 6 | 10 |
| Verified questions per minute | 2.18 | 1.29 | 2.36 |

The second run was faster but answered fewer distinct questions. Eight attempts could not verify a landmark drawn from an earlier scene description. The player could still reach the game ending. The planner now uses the next alternative plays to try unassigned controls after a landmark cannot be confirmed. The scoring rules stayed the same.

The final run verified all eight displayed movement controls, a milestone and an ending. Four landmark checks were inconclusive. The player won 19 times. It ran out of moves during an exploration round while testing W, before the new planning rule first applied. The keypress had replay evidence, so it answered the control question. The loss still counts against goal reach.

Compared with the first Auto run, input p95 fell 16% and verified questions per minute rose 8%. The target of a 25% reduction remains open. Peak concurrency fell from three to two, but overlapping requests still took over five seconds. The final run spent 56.9 cumulative seconds in 20 optional control reviews. Some of this overlapped live play. Reviewing fewer duplicate bindings is worth testing next. None of the three runs recorded a stale action, tester stop, decision timeout or false finding.

The three runs started at one-minute host loads of 14.9, 10.6 and 13.7. The local IDs in order are `device-jKVOTC`, `device-LiFlZ8` and `device-BfsBjz`. Each variant ran once. More repetitions would be needed to separate the effects of scheduling, question choice, model variation and host load.

## Where the time went

- A separate probe kept a completed session alive briefly. Later selector calls still took about 1.3 s. The shipped path releases sessions when each call finishes. It never shares prompt history.
- In a small diagnostic run, reducing a 960 × 640 frame to 384 × 256 did not consistently speed up the prompt. The player keeps full resolution for visual inference.
- The selector returns a short ID. For a repeated task confirmed by earlier play, visible labels and sampled colors can suffice for the opening choice. A disagreement restores full visual review. Each local continuation requires the instruction, a uniquely matching target on the new frame and evidence that the last input worked. The next two actions can use this rule before model review resumes.
- The player keeps conditional click lessons with their screenshots. It avoids asking the model to turn those coordinates into reusable bindings. These changes affect different parts of the timing distribution. The sample of model calls also changes as local rules take over some inputs.

The relay selector with a screenshot used a median of 1,351 prompt characters on the baseline and 660 on the updated build. Median SDK time fell from 1,239 to 1,116 ms. The 40 confirmed openings using the current control list took a median of 768 ms. In discovery the updated player still lost 2 of 80 relay plays, down from 9 of 80. The scored wins alone would hide those mistakes.

## Method and limits

Compared `daf3e21` with the updated player. Relay measurements preceded the changes to marker tracking, movement reviews, parallel scheduling and planning after a missed landmark. Those paths were inactive on the single-player relay runs. Independent keyboard measurements preceded the missed-landmark change, which needs a later round to apply. All comparisons used the same fixture tree, Chrome 159.0.8154.58, local model files 2025.8.8.1141, an Apple M1 Max and the pinned Firebase SDK. Each discovery play allowed ten decisions, and each scored play allowed 14. Both had a 60-second limit. Follow-ups were disabled. The probe disabled cloud access. Timings end at the saved post-play checkpoint. Findings come from the local audit. Live cloud latency, cloud report quality and agreement with human testers remain unmeasured.

Only the first event of a scored decision counts toward model or local input timing, and only if applied and not a wait. Model time includes selector fallback. The input measurement also includes capture, browser transfer, scheduling and stale-target checks. Active time includes discovery, unsuccessful attempts, planning and reviews. The verified count deduplicates repeated questions within each independent campaign. Decision timeouts include discovery.

The baseline ran first. Median host load at campaign start was 17.0 for the baseline and 10.6 for the updated relay runs. Each batch included startup costs. Chrome closed during discovery of baseline trial 116 on the faulty game. The incomplete recording was retained separately. That layout and the six remaining cases were run with their original seeds. Differences in workload and cold starts limit causal claims. The games are controlled probes, and the results cannot predict the same speed or accuracy on an arbitrary game.

The comparisons used Git fixture tree IDs. A later metadata change fingerprints the seed server and actual game files on disk. A separate one-round smoke check on each relay with the new fingerprint reached both transfers and detected only the faulty one. These two cases are excluded from the paired totals.

See the [device benchmark guide](../../tests/fixtures/README.md#paired-device-benchmark). Use the updated probe files on both builds, the same installed model and separate histories. These inputs reproduce the measured layouts. Reserve another range for a new evaluation.

```sh
FIRST_TRIAL=100 TRIALS=20 ROUNDS=1 PLAYERS=1 GAMES=relay-a,relay-b node tools/hybrid-probe/campaign.mjs
FIRST_TRIAL=100 TRIALS=5 ROUNDS=1 PLAYERS=1 GAMES=keyboard node tools/hybrid-probe/campaign.mjs
FIRST_TRIAL=40 TRIALS=1 ROUNDS=20 PLAYERS=auto GAMES=keyboard node tools/hybrid-probe/campaign.mjs
```

Benchmark data stays in the ignored `.first-five/benchmarks/` directory. The paired relay runs are `device-bwE7Mf` and `device-A6Bfwt`. The independent keyboard runs in table order are `device-CBfKql`, `device-npYXNs`, `device-EWwNlB` and `device-kEviJN`.
