# First Five

First Five playtests browser games using Gemini Nano 4 in desktop Chrome and Cloud Gemini through Firebase AI Logic. Paste a playable game URL and click **Playtest**. The AI learns the controls from the screen, plays 20 scenarios by default, and records what happens. Select a finding in the report to replay the action and compare its before and after screenshots.

Built for the **Firebase Hybrid AI Hackathon (#BuildHybridAI 2026)** ([official competition rules](https://firebasehybridaihackathon.devpost.com/rules)). Licensed under the [Apache License 2.0](LICENSE).

## Test your own game

First Five and your game can both run on your computer. Firebase AI Logic provides the cloud investigation and final report. Configure one Firebase web app for First Five and reuse it for every game.

### 1. Install First Five

Download and unzip the repository or clone it with Git. Open a terminal in the folder containing `package.json`. Install Node.js 24.x (24.7 or newer) and desktop Google Chrome 158 or newer (tested on Chrome 158). Run these commands from the repository folder.

```sh
npm ci
npx playwright install ffmpeg
```

Copy `.env.example` to `.env` in that folder (`cp .env.example .env` on macOS/Linux or `Copy-Item .env.example .env` in PowerShell). For on-device play, Chrome needs a compatible machine, space for the model, and internet access for its initial download. The launcher requests the v4 foundation model in its dedicated Chrome profile using the “Gemma 4 for Built-in AI” setting specified by the organizers. Keep at least 22 GB free on the profile volume for the first download. [Hackathon FAQ](https://firebasehybridaihackathon.devpost.com/details/faqs) [Chrome requirements](https://developer.chrome.com/docs/ai/prompt-api)

### 2. Connect Firebase once

1. Create or open a Firebase project. In **AI Logic → Get started**, choose **Gemini Developer API** and finish setup. The project needs available Gemini quota for reports. [Firebase console](https://console.firebase.google.com/)
2. In **Project settings → General → Your apps**, register a **Web** app for First Five. Skip the Firebase Hosting option. Open the web app’s SDK configuration and copy these four values into `.env`.

| From `firebaseConfig` | Field in `.env` |
| --- | --- |
| `apiKey` | `FIRST_FIVE_FIREBASE_API_KEY` |
| `authDomain` | `FIRST_FIVE_FIREBASE_AUTH_DOMAIN` |
| `projectId` | `FIRST_FIVE_FIREBASE_PROJECT_ID` |
| `appId` | `FIRST_FIVE_FIREBASE_APP_ID` |

### 3. Configure Firebase App Check

For a local clone, use a private debug token so Firebase accepts cloud requests from your machine.

1. Obtain a reCAPTCHA v3 key pair. In **Firebase Console → App Check → Apps**, register the First Five web app with the reCAPTCHA provider and enter the **secret key** there. Put the corresponding **site key** in `FIRST_FIVE_APP_CHECK_SITE_KEY` in `.env`. Leave the provider at its default, `recaptcha-v3`. [Firebase v3 setup](https://firebase.google.com/docs/app-check/web/recaptcha-provider)
2. In the same web app’s **⋮ → Manage debug tokens**, create a token for your machine. Uncomment `FIRST_FIVE_APP_CHECK_DEBUG_TOKEN` in `.env` and set it to that token. Keep the file private. [Firebase debug token guide](https://firebase.google.com/docs/app-check/web/debug-provider)

If your team already registered a reCAPTCHA Enterprise key, use its public site key and set `FIRST_FIVE_APP_CHECK_PROVIDER=recaptcha-enterprise`. Use a registered debug token for localhost. [Enterprise provider setup](https://firebase.google.com/docs/app-check/web/recaptcha-enterprise-provider)

### 4. Run your first playtest

1. Start your game with its usual development command. Open its URL in a fresh Chrome window and check that you can play without signing in. A local URL such as `http://localhost:5173/` works, as does a public HTTPS URL. Keep the game running and reserve port `4173` for First Five.
2. In the First Five repository, run `npm start`. The launcher opens the controller in its own Chrome window at `http://127.0.0.1:4173/`. Use that window to start the test.
3. Paste your **Game URL**, optionally describe the controls, and set **Scored playtest scenarios** to **1** for a short first run (the default is 20). Leave **Share selected game frames with Cloud Gemini** unchecked to keep screenshots local. Cloud Gemini still receives text summaries.
4. Click **Playtest**. Allow time for Chrome to download Gemini Nano on first use. When the **Consolidated Report** appears, select a cited finding, if present, to see its recording and paired screenshots.

For the next game, paste its URL and click **Playtest** again. If you closed First Five, reopen it with `npm start`. Restart it after editing `.env`.

---

## Try a sample game

Run `node tests/fixtures/server.mjs` in a separate terminal with the environment variable `PORT` set to `4174`. On macOS/Linux, use `PORT=4174 node tests/fixtures/server.mjs`. Paste `http://127.0.0.1:4174/keyboard` into First Five and enter “Use the arrow keys to move to the goal.” The two mouse games at `/tap-a` and `/tap-b` provide a working Help dialog and a deliberately stuck one.

## Verify your setup

- **Check the installation** with `npm run verify`. This runs type checks, lint, the build, and real Chrome tests with deterministic model responses. It requires no Firebase account.
- **Check live on-device inference** with First Five closed. Run `node tools/hybrid-probe/run.mjs --device-only --profile=.first-five/profile --timeout=900000`. The first download can take several minutes. A successful probe reports ten screenshot decisions with source `device`. The SDK reports inference location. To confirm the model generation, open `chrome://on-device-internals` in the controller profile and inspect **Broker State** for the Gemma 4 Prompt API solution. If Chrome hides internal pages, enable them in `chrome://chrome-urls` first.
- **Check cloud access** by completing a live playtest. For an App Check error, check the web app registration, site key and debug token. For a quota error, restore Gemini quota, reopen the saved run and click **Retry Report**.

Run recordings and checkpoints are stored in `.first-five/runs/`. The local build includes the values used by the web SDK, including a configured debug token. Keep `.env`, `dist/`, recordings, and Chrome profiles private.

[Architecture](docs/architecture.md) · [Submission description](docs/submission/devpost-description.md) · [Third-party notices](docs/submission/third-party-notices.md)
