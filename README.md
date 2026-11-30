# First Five

<img src="docs/submission/first-five-logo.png" alt="First Five logo" width="480">

First Five playtests browser games using Gemini Nano 4 in desktop Chrome and Cloud Gemini through Firebase AI Logic. Paste a playable game URL and choose **Start playtest**. First Five reads the game screen, tries the visible controls in two discovery plays, then spends its default budget of 20 scored attempts on playthroughs, exploration and fresh attempts to reproduce failures. Choose **View evidence** beneath a finding to replay the cited action and compare its before and after screenshots.

Progression is on by default. The first player pursues the game's visible objective. As plays finish, later players try new milestones, approaches and recovery paths. They locate targets again on each layout. For a batch of short preplanned checks, clear **Play for progression across attempts** in **Test settings**.

During progression the player tries advertised controls in active gameplay. Open **Recorded attempts**, expand a scored attempt, and choose **Goal source** to see the instruction and frame behind its goal when available.

Set **Maximum follow-ups** in **Test settings** to give the tester up to 20 extra plays after the scored rounds. The default is 3. Set it to 0 to go straight to the report. Follow-ups run one at a time so each decision can use the previous result. Investigation ends early when there is no distinct test to run.

Cloud Gemini writes the detailed final report from the recorded evidence, including completed follow-ups. The tester checks citations against the replay. The **TL;DR** covers what was tested, bugs or unusual results, and a next action. The on-device model selects those statements from the evidence. If the device model is unavailable, the report shows a recorded-evidence summary. **Summarize on device** refreshes the brief only.

**Scored rounds** shows observed wins, losses, unknown outcomes and the distribution of verified final scores. Inspect a round to see the source frame. When repeated inputs stop producing progress, the tester can try another direction and schedule a fresh attempt. With frame sharing on, Cloud Gemini can compare four frames and their intervening inputs to help the next player decide what to try.

Open **Metrics** while playing or from the saved report to see total run time including reporting, host CPU and memory, local and cloud replies by purpose, failed requests, context recoveries and frame-to-input delay.

Built for the **Firebase Hybrid AI Hackathon (#BuildHybridAI 2026)** ([official competition rules](https://firebasehybridaihackathon.devpost.com/rules)). Licensed under the [Apache License 2.0](LICENSE).

## Local setup

The default playtest needs Gemini Nano downloaded in the Chrome profile that First Five opens. On first use, **Start playtest** can start the model download. [Gemini Nano setup and troubleshooting](docs/setup.md#download-and-check-gemini-nano)

Configure Firebase once and reuse it across games. First Five and the game can both run on your computer.

- [Set it up yourself](docs/setup.md) for installation, Firebase setup and your first playtest.
- [Give setup to a coding agent](docs/agent-setup.md) to have it install dependencies, reuse your configuration, verify the checkout and launch First Five.

From a coding agent with access to the checkout, paste this prompt.

> Follow `docs/agent-setup.md` and start First Five on my computer. Use the included sample game unless I give you a game URL.

## Verification

GitHub runs `npm run verify:ci` for changes to code and configuration on `master` and pull requests targeting it. This checks types, lint, unit tests and the production build. Run `npm run verify` locally for full verification, including recorded Chrome playtests.

## After setup

To guide discovery, add **Control hints (optional)** in **Test settings**. For example, “Open Controls first” gives discovery a different first goal. Leave hints empty to let the player learn from the game. On a menu, the model can select a visible caption and click its position. First Five can also read English captions drawn on a canvas locally.

In preplanned scenario mode, Nano builds a move set for the game. During play it can choose a learned move locally or ask the full player to inspect the screen.

Run `npm start` and paste a playable URL into the Chrome window it opens. Open **Test settings** and set **Scenarios** to **1** for a short first run. Choose **Start playtest** to begin.

**Frame sharing** starts on for new runs. Cloud Gemini can use live screenshots for fallback play and selected frames for analysis. Turn it off before starting to keep screenshots local. Videos always stay on your device.

**Play game sound** in Test settings controls local playback during the demonstration and automated play. To show a move yourself, choose **Demonstrate play**, then **Finished demonstrating**. Review the learned controls or edit your notes before starting. Demonstration review can reuse lessons saved for the same game URL. **Finish and report** ends active play and asks Cloud Gemini to review the evidence collected so far. Open **Recent runs** to revisit a saved report.

For a read-only review of a saved run, use `node bin/audit-run.ts <run-id>`. It checks local media and prints coverage, visible failures and cited event IDs. Older runs may need several minutes of local text recognition. Supply the runs directory as a second argument if it differs from `.first-five/runs`. Add `--stalls` to replay local movement-stall detection over saved PNG frames and print the affected attempts and event IDs.

**Concurrent plays** starts on **Auto**. Progression starts with one baseline play, then increases parallel play while the machine has capacity and play stays responsive. Choose **Manual limit** to set a maximum (initially 5). Each session tests the same game in a fresh context. Select its tile to follow it, or press Escape to return to the overview. Later sessions receive relevant observations from finished plays.

[Sample games](docs/setup.md#try-a-sample-game) · [Verification and troubleshooting](docs/setup.md#verify-your-setup) · [Architecture](docs/architecture.md) · [Submission description](docs/submission/devpost-description.md) · [Third-party notices](docs/submission/third-party-notices.md)
