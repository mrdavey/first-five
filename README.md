# First Five

First Five playtests browser games using Gemini Nano 4 in desktop Chrome and Cloud Gemini through Firebase AI Logic. Paste a playable game URL and click **Playtest**. The AI learns the controls from the screen, plays 20 scenarios by default, and records what happens. Select a finding in the report to replay the action and compare its before and after screenshots.

Built for the **Firebase Hybrid AI Hackathon (#BuildHybridAI 2026)** ([official competition rules](https://firebasehybridaihackathon.devpost.com/rules)). Licensed under the [Apache License 2.0](LICENSE).

## Local setup

The default playtest needs Gemini Nano downloaded in the Chrome profile that First Five opens. On first use, click **Playtest** to start the download and wait for **On-device model ready**. [Gemini Nano setup and troubleshooting](docs/setup.md#download-and-check-gemini-nano)

Configure Firebase once and reuse it across games. First Five and the game can both run on your computer.

- [Set it up yourself](docs/setup.md) for installation, Firebase setup and your first playtest.
- [Give setup to a coding agent](docs/agent-setup.md) to have it install dependencies, reuse your configuration, verify the checkout and launch First Five.

From a coding agent with access to the checkout, paste this prompt.

> Follow `docs/agent-setup.md` and start First Five on my computer. Use the included sample game unless I give you a game URL.

## After setup

Run `npm start` and paste a playable URL into the Chrome window it opens. Set **Scored playtest scenarios** to **1** for a short first run, then click **Playtest**.

[Sample games](docs/setup.md#try-a-sample-game) · [Verification and troubleshooting](docs/setup.md#verify-your-setup) · [Architecture](docs/architecture.md) · [Submission description](docs/submission/devpost-description.md) · [Third-party notices](docs/submission/third-party-notices.md)
