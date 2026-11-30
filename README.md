# First Five

First Five is an AI playtester for browser game developers. Give it a playable URL and watch it figure out the controls, pursue the goal it sees on screen, and try again when it gets stuck. You get a report showing how far it got and what went wrong, with a replay of the exact input behind each finding.

Use it on a local build before you hand it to players. Can a newcomer get from the title screen into the game? Does a control do what the tutorial promises? You can start with just the URL, then add a hint or demonstrate a move if you want to test something specific.

[Set up First Five](docs/setup.md) · [Try a sample game](docs/setup.md#try-a-sample-game) · [Set up with a coding agent](docs/agent-setup.md)

## Where the player got stuck in *Excuse Me*

Watch the backpack and the café table as the game clock advances. In this playtest, the player tried **D**, **A**, and **Right Arrow**. At 0:11, 1:36, and 4:39, the character is still in the same corner between the table and the wall.

<p>
  <a href="docs/excuse-me-corner-0011.png"><img src="docs/excuse-me-corner-0011.png" width="270" alt="At 0:11, the character with the orange backpack stands between a café table and the red wall."></a>
  <a href="docs/excuse-me-corner-0136.png"><img src="docs/excuse-me-corner-0136.png" width="270" alt="At 1:36, the backpack is still beside the seated café patron."></a>
  <a href="docs/excuse-me-corner-0439.png"><img src="docs/excuse-me-corner-0439.png" width="270" alt="At 4:39, the character remains against the same wall beside the table."></a>
</p>

First Five recorded **65 movement inputs in 4 minutes 28 seconds** during this attempt and flagged the episode as **“Possible movement obstruction”**. The report cites similar delays in five sessions. Choose **View evidence** to replay the inputs and judge what blocked the route. [Play *Excuse Me*](https://excuse-me-4c134.web.app/)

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

Gemini Nano 4 in desktop Chrome handles on-device play. Cloud Gemini investigates and writes the report through Firebase AI Logic. **Frame sharing** is on by default for cloud fallback and analysis. Turn it off before starting to keep screenshots on your machine. Cloud Gemini still receives text summaries. Videos always stay local.

## Run your first playtest

You'll need desktop Chrome 158 or later, Node.js 24.x (24.7 or later), and a Firebase project with available Gemini quota. The [setup guide](docs/setup.md) covers installation, Firebase App Check, and Chrome's first model download.

Once configured, run `npm start`. In the Chrome window that opens, paste the URL of your local or hosted game. For a short run, open **Test settings**, set **Scenarios** to **1** and **Maximum follow-ups** to **0**, then choose **Start playtest**.

<details>
<summary>Start with a coding agent</summary>

Give an agent with access to this checkout the following prompt.

> Follow `docs/agent-setup.md` and start First Five on my computer. Use the included sample game unless I give you a game URL.

</details>

<details>
<summary>Guide a run or revisit a report</summary>

- Add **Control hints** to focus discovery, or use **Demonstrate play** to show a move. Review the learned controls before starting.
- To run short, preplanned checks, clear **Play for progression across attempts**. **Concurrent plays** defaults to **Auto** and adjusts to your machine's capacity.
- Choose **Finish and report** to review the evidence collected so far. Open **Recent runs** to revisit it later. If cloud reporting fails, **Retry report** reuses the saved play.
- Open **Metrics** for run time, CPU and memory use, and local and cloud requests. To inspect a saved run from the terminal, use `node bin/audit-run.ts <run-id>`. Add `--stalls` to check recorded frames for movement stalls.

</details>

## Development

Run `npm run verify` for type checks, lint, unit tests, the production build, and recorded Chrome playtests. The tests use deterministic model responses and require no Firebase credentials. GitHub runs `npm run verify:ci` for types, lint, unit tests, and the build. [Architecture](docs/architecture.md) · [Verification and troubleshooting](docs/setup.md#verify-your-setup)

Built for the **Firebase Hybrid AI Hackathon (#BuildHybridAI 2026)**. [Submission](docs/submission/devpost-description.md) · [Third-party notices](docs/submission/third-party-notices.md) · [Apache License 2.0](LICENSE)
