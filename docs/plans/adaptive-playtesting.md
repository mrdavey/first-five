# Adaptive playtesting implementation plan

First Five should spend its budget playing toward the game's objectives, exploring meaningful variations, and gathering evidence a developer can act on. A run can finish with areas still untested.

The [reliability and performance plan](playtest-reliability.md) covers the next round of work on report accuracy, player behavior and decision speed.

| Integration | Behavior | Acceptance check |
| --- | --- | --- |
| Plan while playing | Begin with a sustained playthrough. Use finished sessions to choose the next milestone, an untried mechanic, a plausible variation, a recovery attempt or a fresh reproduction. | A second goal sees the first outcome. Parallel workers receive separate assignments. Existing saved reports and explicit scenario campaigns still work. |
| Act on the current game | Read visible instructions, distinguish actionable controls from status text, reacquire targets after a layout change and support short simultaneous key holds. | Real Chrome receives both keys, releases them after interruption, and skips a delayed input if its target has moved. An unfamiliar layout still permits progress. |
| Assess evidence | Record explicit failure screens and recovery outcomes. Include coverage gaps and cite replayable events. Revisit a previous run locally. | The offline audit of the November 30 run surfaces its loading failure and incomplete coverage. The saved original stays intact. |
| Measure the run | Show compute, model sources, failures, latency and input timing while playing and when reviewing a saved checkpoint. | Keyboard and touch can open Metrics in live play and review. Counts survive reopening and a report retry. Older recordings show which measurements are available. |
| Evaluate generalization | Use independent layouts of a healthy game and a twin with a failure behind three successful interactions. Give each build the same budget. | Record the fraction reaching the late mechanic, the fraction encountering the failure and findings against the healthy build. Inspect actual device-model behavior separately from deterministic CI. |

The benchmark measures a specific game mechanic. Reaching an ending establishes coverage of that route. Different branches, accessibility needs, and subjective player experience require their own evidence.

## Automatic exploration and reporting

| Work | Acceptance check |
| --- | --- |
| Give parallel players different questions and revisit observed branches. | Pending assignments reserve their question. A fresh player can return to a visible milestone and try another route or input. |
| Carry evidence of actions and outcomes between attempts. | Later players receive bounded, cited lessons, including ineffective actions, and reacquire landmarks in a new layout. |
| Review uncertain movement and test alternatives. | Four or five chronological frames can distinguish apparent stalls from an animated background. Suspect and ordinary-route trials respect consent and the saved budget. Reports count recurrence, escape and inconclusive trials. |
| Vary how people play. | New scored plays rotate player styles and vary grounded input timing. Demonstration timing can inform behavior when available. |
| Adapt to real-time games. | Familiar actions can use a fast device decision. New situations get strategic review. Stale inputs affect automatic concurrency. |
| Compare outcomes with earlier tests. | Reports show verified results and tester failures with denominators, plus the latest comparable completed run when available. Known game versions are labeled. Unknown versions and small samples do not imply a regression. |

Start with the game URL. These behaviors use the ordinary progression and reporting paths and require no hints, demonstration or benchmark dataset.
