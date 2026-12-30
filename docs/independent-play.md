# Independent play

Use a [portable test](portable.md) for a question that needs fresh attempts. The regular progression and short scenario workflows still share learning. An independent run gives each attempt its own browser context and sends only its current screen, visible controls, recent actions and neutral play objective to the player. Directed tests replace that objective with the approved player brief. Neither mode runs discovery, accepts a demonstration, reads or saves shared lessons, or launches follow-ups.

## Assignments and timing

Each condition defaults to five scored attempts. Alternation starts with the unaided condition. The initial checkpoint reserves every slot before Chrome opens. A repeated request ID reopens the existing run. Use a new ID to run the same test again. Resume spends only unstarted slots. An interrupted attempt stays in the counts with its original evidence.

Startup includes navigation. Its default limit is 30 seconds. Play begins on the first usable frame or the first matching start caption. The default play budget is 300 seconds, 600 decisions and 1,200 inputs. Model calls, retries and waits use play time. Video offsets start at the recording's first frame and can differ from elapsed play time. Frames without a play time cannot verify a milestone.

If the game saves progress on a server, mark the request with `sharedProgress: true`. A new browser context cannot reset those accounts. Exclude such runs from fresh-start claims.

## Read results

The evaluator matches complete visible captions, ignoring case and repeated spaces. A prerequisite must appear on an earlier frame. A successful input effect requires an applied input, its owned before and after frames and a newly visible matching caption. Use a key and a before caption to narrow the eligible inputs. A missing after frame, unknown visual change or unreached scene stays unresolved. The evaluator cannot infer speed, cause or reward from unrelated animation. Inspect the frames when a game has no reliable visible indicator.

A cue and an elapsed threshold must both be satisfied when both are specified. The next eligible decision receives the hint once. Prior success suppresses delivery. Acknowledgment requires an explicit reply from the adapter. A delivered hint alone earns no milestone.

`studyResults(run)` counts each scored assignment once. Overall success requires every milestone and divides by all assigned slots. Interaction success divides attempts with a verified effect by attempts with an eligible applied input. Median time uses only successful attempts. Tester stops, visible contradictions, losses and successes may overlap. An explicit contradiction can warrant investigation. A missed cue alone does not establish a defect. Compare the condition totals before looking at the smaller group that received a hint. These are observations of AI players.

## Reproduce the checks

Run `node --test tests/campaign/independent.test.ts tests/e2e/independent.integration.ts` with Chrome and the pinned Playwright FFmpeg installed. The two local tracks test a visible speed change and a failed interaction after sustained movement. To include a full five-minute deadline check, run `FIRST_FIVE_LONG_TRIAL=1 node --test tests/e2e/independent.integration.ts`. The tests use deterministic replies and need no provider credentials.
