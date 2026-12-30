# First Five

First Five is an AI playtester for browser game developers. Give it a playable URL and watch it figure out the controls, pursue the goal it sees on screen, and try again when it gets stuck. You get a report showing how far it got and what went wrong, with a replay of the exact input behind each finding.

Use it on a local build before you hand it to players. Can a newcomer get from the title screen into the game? Does a control do what the tutorial promises? You can start with just the URL, then add a hint or demonstrate a move if you want to test something specific.

[Set up First Five](docs/setup.md) · [Try a sample game](docs/setup.md#try-a-sample-game) · [Set up with a coding agent](docs/agent-setup.md)

## Run a repeatable test

Open [Portable test](docs/controller.md) to test an observable milestone. Choose [independent play](docs/independent-play.md) for fresh attempts, alternate a hint with unaided play, or give the player a specific reproduction task. Review counts and cited actions, then repeat the same test on a new build. The [CLI and bundle guide](docs/portable.md) covers headless execution and offline inspection.

[Input and drag controls](docs/input.md) · [Model consent and benchmarks](docs/model-routing.md) · [Source releases](docs/source-releases.md)

## Where the player got stuck in *Excuse Me*

*Excuse Me* is a web game in development. In three separate sessions, the AI player got stuck between a café table and a striped wall. Look for the orange backpack in each screenshot. The chair can be empty, a traveler can pass, or a pedestrian can stop to talk. The player keeps trying to move past the same table.

| Empty café chair | Traveler passing | Pedestrian asking for help |
| --- | --- | --- |
| [![The backpacked player stands between the empty café chair and the striped wall.](docs/excuse-me-corner-empty-chair.png)](docs/excuse-me-corner-empty-chair.png) | [![A traveler with a suitcase passes a seated patron while the player faces the same corner.](docs/excuse-me-corner-passing-traveler.png)](docs/excuse-me-corner-passing-traveler.png) | [![A pedestrian asks for help beside the occupied café table. The player is still against the wall.](docs/excuse-me-corner-request-for-help.png)](docs/excuse-me-corner-request-for-help.png) |
| 18 movement inputs in 1:31 | 76 movement inputs in 4:05 | 48 movement inputs in 2:58 |

First Five flagged a **possible movement obstruction** across five sessions. In the report, **View evidence** jumps to the recorded input so the developer can watch what happened at that corner.

## How a playtest works

```mermaid
flowchart TD
    url[Playable game URL] --> learn[Discover controls]
    learn --> play[Play toward visible goals]
    play --> report[Review the report and replays]
    play -->|Possible issue| retry[Retry in a fresh session]
    retry --> report
```

On a direct start, First Five plays twice to learn the controls. It then uses a default budget of 20 scored attempts. Each starts in a fresh browser session and can use observations from finished plays to try a new milestone, a different route, or a recovery. Up to 3 extra plays are available to investigate a possible issue.

The report shows where play ended, which controls went untried, and which observations still need investigation. When the game displays a final score or a win or loss, you can inspect the frame it came from.

With an [optional Gemini API key](docs/setup.md#use-gemini-decision-2), Gemini Decision 2 chooses the next action from each fresh screenshot, learned keys and current targets. The default target is one decision every half second per player. Gemini Nano 4 in Chrome handles uncertain frames and remains the default player without a key. Cloud Gemini investigates and writes the report through Firebase AI Logic.

**Frame sharing** is on by default for play and analysis. Turn it off before starting to keep screenshots on your machine. If the device is unavailable, private play stays in setup. Start again when Chrome is ready. Text sharing has a separate control. Turn both off to keep model requests on the device and finish from recorded evidence. The controller keeps videos local. Review any files you choose to export.

## Run your first playtest

You'll need desktop Chrome 158 or later, Node.js 24.x (24.7 or later), and a Firebase project with available Gemini quota. The [setup guide](docs/setup.md) covers installation, Firebase App Check, and Chrome's first model download.

Once configured, run `npm start`. In the Chrome window that opens, paste the URL of your local or hosted game. For a short run, open **Test settings**, set **Scenarios** to **1** and **Maximum follow-ups** to **0**, then choose **Start playtest**.

### Start with a coding agent

Give an agent with access to this checkout the following prompt.

> Follow `docs/agent-setup.md` and start First Five on my computer. Use the included sample game unless I give you a game URL.

### Guide a run or revisit a report

- Start with a game URL. Parallel players pursue different questions, revisit visible landmarks and try novice, practiced and exploratory play. They learn from results on earlier layouts.
- When movement looks stuck, the tester can review four recent frames and investigate the same input on an ordinary route. The report shows how often the obstruction recurred or the player escaped, including inconclusive checks.
- **Scored rounds** shows game outcomes, tester errors, score distribution and results by player style. **Compare with previous run** appears when local history contains a comparable completed run for the same URL.
- Choose **Mute all games** during a run to silence every active game and each game that opens later in the run. **Unmute all games** restores playback. To start quietly, clear **Play game sound** in **Test settings**.
- Add **Control hints** to focus discovery, or use **Demonstrate play** to show a move. Review the learned controls before starting.
- To run short, preplanned checks, clear **Play for progression across attempts**. **Concurrent plays** defaults to **Auto** and adjusts to your machine's capacity.
- Choose **Finish and report** to review the evidence collected so far. Open **Recent runs** to revisit it later. If cloud reporting fails, **Retry report** reuses the saved play.
- Open **Manage history** to select individual runs or **Select all**. Choose **Delete selected** and confirm to permanently remove their reports, screenshots, recordings, and logs. First Five keeps shared game lessons for future playtests.
- Open **Metrics** for run time, CPU and memory use, and local and cloud requests. **Gemini Decision 2** shows the estimated cost of the input tokens Google reported for this run. When goal selection fails, **Planning diagnostics** shows the affected rounds, the reason and how play continued. To inspect a saved run from the terminal, use `node bin/audit-run.ts <run-id>`. Add `--stalls` to check recorded frames for movement stalls.

## Development

Run `npm run verify` for type checks, lint, unit tests, the production build, and recorded Chrome playtests. The tests use deterministic model responses and require no Firebase credentials. GitHub runs `npm run verify:ci` for types, lint, unit tests, and the build, then checks fixtures and deterministic Chrome campaigns. See the [local benchmark guide](tests/fixtures/README.md#paired-device-benchmark) to measure play with the installed device model. [Architecture](docs/architecture.md) · [Verification and troubleshooting](docs/setup.md#verify-your-setup) · [Reliability and performance plan](docs/plans/playtest-reliability.md) · [On-device benchmark results](docs/verification/play-latency-2026-12-14.md)

Built for the **Firebase Hybrid AI Hackathon (#BuildHybridAI 2026)**. [Submission](docs/submission/devpost-description.md) · [Third-party notices](docs/submission/third-party-notices.md) · [Apache License 2.0](LICENSE)
