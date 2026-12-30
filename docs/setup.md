# Set up First Five

First Five and your game can both run on your computer. Firebase AI Logic provides the cloud investigation and final report. Configure one Firebase web app for First Five and reuse it for every game.

## Install First Five

Download and unzip the repository or clone it with Git. Open a terminal in the folder containing `package.json`. Install Node.js 24.x (24.7 or newer) and desktop Google Chrome 158 or newer (tested on Chrome 158). Run these commands from the repository folder.

```sh
npm ci
npx playwright install ffmpeg
```

Keep your existing `.env` if you have one. On a fresh checkout, copy [`.env.example`](../.env.example) to `.env` (`cp .env.example .env` on macOS/Linux or `Copy-Item .env.example .env` in PowerShell).

## Connect Firebase once

If your existing `.env` already works with this project, skip to [Run your first playtest](#run-your-first-playtest).

1. Create or open a Firebase project. In **AI Logic → Get started**, choose **Gemini Developer API** and finish setup. The project needs available Gemini quota for reports. [Firebase console](https://console.firebase.google.com/)
2. In **Project settings → General → Your apps**, select the First Five **Web** app or register one. Skip the Firebase Hosting option. Open the web app’s SDK configuration and copy these four values into `.env`.

| From `firebaseConfig` | Field in `.env` |
| --- | --- |
| `apiKey` | `FIRST_FIVE_FIREBASE_API_KEY` |
| `authDomain` | `FIRST_FIVE_FIREBASE_AUTH_DOMAIN` |
| `projectId` | `FIRST_FIVE_FIREBASE_PROJECT_ID` |
| `appId` | `FIRST_FIVE_FIREBASE_APP_ID` |

## Configure Firebase App Check

For a local clone, use a private debug token so Firebase accepts cloud requests from your machine.

1. Obtain a reCAPTCHA v3 key pair. In **Firebase Console → App Check → Apps**, register the First Five web app with the reCAPTCHA provider and enter the **secret key** there. Put the corresponding **site key** in `FIRST_FIVE_APP_CHECK_SITE_KEY` in `.env`. Leave the provider at its default, `recaptcha-v3`. [Firebase v3 setup](https://firebase.google.com/docs/app-check/web/recaptcha-provider)
2. In the same web app’s **⋮ → Manage debug tokens**, create a token for your machine. Uncomment `FIRST_FIVE_APP_CHECK_DEBUG_TOKEN` in `.env` and set it to that token. Keep the file private. [Firebase debug token guide](https://firebase.google.com/docs/app-check/web/debug-provider)

If your team already registered a reCAPTCHA Enterprise key, use its public site key and set `FIRST_FIVE_APP_CHECK_PROVIDER=recaptcha-enterprise`. Keep a working localhost setup as it is. If App Check rejects localhost, use a registered debug token for development. [Enterprise provider setup](https://firebase.google.com/docs/app-check/web/recaptcha-enterprise-provider)

## Use Gemini Decision 2

This is optional. Keep the Firebase setup for discovery, fallback and reporting. Add a separate [Gemini Developer API key](https://aistudio.google.com/apikey) to the ignored `.env` as `FIRST_FIVE_DECISIONS_API_KEY` or set that environment variable before `npm start`. Use a private key. The public Firebase web key serves a different purpose. Never prefix a private key with `VITE_`.

With a key configured, open **Frame sharing → Gemini Decision 2**. New shared runs target a screenshot every 0.5 seconds per player. Choose **Every second** for a slower pace or **Off** to prefer local play. Turning frame sharing off keeps all screenshots on your device. With sharing on, Google can receive the game screen, goal, control hints, learned bindings and recent play. Google [lists different data use for free and paid tiers](https://aistudio.google.com/docs/pricing#gemini-decision-2). Use a game and notes you can share.

**Metrics → Gemini Decision 2** shows choices, reviews, unavailable requests and estimated US dollars for reported tokens. If most calls are unavailable, check the key, network and [API quota](https://aistudio.google.com/usage). Lower the concurrent play limit or use the one-second interval. A request that takes over 1.2 seconds falls back to the existing player. A slow game, model call or long key hold can reduce the sampling rate.

### Cost per playtest

Budget roughly **US$0.12–$0.15 for a 20-scenario progression run** at December 2026 [paid prices](https://aistudio.google.com/docs/pricing). This is a projection from two completed local runs with 551 and 670 play requests. One had sharing disabled, so its count is used only to estimate workload. Both had six attempts end in model errors. Longer uninterrupted games can cost more.

- About 611 decisions at 1,110 input tokens each cost **$0.068** at $0.10 per million. Rebuilding prompts from the shared run's saved controls, goals and actions gave about 2,900 characters per request, roughly 830 text tokens at 3.5 characters per token. Add [280 for a low-resolution image](https://aistudio.google.com/docs/media-resolution#token-counts), using Google's Gemini 3 and 4 budget as a proxy. Decision 2 has no output charge. Private runs skip this cost.
- A follow-up selection and one report add about **$0.05** at [Flash-Lite rates](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite). The estimate uses about 415,000 characters of reconstructed prompts across both calls, 3.5 characters per token, eight images and 2,000 output tokens per call. The second run needed three report calls, bringing the projected average across both workloads to about **$0.15**.
- Actual cost depends on how many decisions, cloud fallbacks, reviews, extra attempts and report retries run. The example assumes other inference stays on device. The default progression budget allows up to 2,320 decisions (two discovery plays of 10, 20 scored plays of 100 and three follow-ups of 100). At the same assumed size, that would be about $0.26 for Decision 2 alone. Metrics excludes other models, free allowances and responses without usage data. Check the provider's billing dashboard for actual charges.

## Run your first playtest

1. Start your game with its usual development command. Open its URL in a fresh Chrome window and check that you can play without signing in. A local URL such as `http://localhost:5173/` works, as does a public HTTPS URL. Keep the game running and reserve port `4173` for First Five.
2. In the First Five repository, run `npm start`. The launcher opens the controller in its own Chrome window at `http://127.0.0.1:4173/`. Use that window to start the test.
3. Paste your **Game URL**, open **Test settings**, optionally add **Control hints**, and set **Scenarios** to **1** for a short first run (the default is 20). For parallel scenarios, leave **Concurrent plays** on **Auto** or choose **Manual limit** and enter a positive whole number (initially 5). New runs start with **Frame sharing** on. Turn it off before starting to keep screenshots local. Text summaries can still go to Cloud Gemini when text sharing is enabled. Turn both permissions off for local inference and an evidence-only finish.
4. Choose **Start playtest**. First Five reads the game screen and tries its controls in two discovery plays before scoring. On first use, [check the Gemini Nano download](#download-and-check-gemini-nano).
5. Watch the latest game frame during play. Open **Metrics** to view compute and model measurements, then **Live play** to return. Metrics is also available in the saved report. When the **Playtest report** appears, choose **View evidence** beneath a finding to see its recording and paired screenshots. Expand **Recorded attempts** for individual outcomes or **Run details** for model information and the JSON download.

To show a control yourself, choose **Demonstrate play** from setup, play in the First Five window and choose **Finished demonstrating**. Review **What First Five learned**, answer any questions or edit **Control notes (optional)**. Choose **Keep demonstrating** for another round or **Start playtest** to begin. One autonomous discovery play then checks the demonstrated controls.

For the next game, choose **New playtest** and paste its URL. If you closed First Five, reopen it with `npm start`. Restart it after editing `.env`.

### Download and check Gemini Nano

With frame sharing off, First Five needs a local Gemini Nano model to read game screenshots. Chrome downloads the model separately on first use. Use a compatible computer with at least 22 GB free on the drive containing the Chrome profile and an unmetered internet connection for the download. [Chrome hardware and network requirements](https://developer.chrome.com/docs/ai/prompt-api#hardware-requirements)

Choose **Start playtest** in the Chrome window opened by `npm start` and keep the controller open. If you chose to demonstrate, **Finished demonstrating** also prepares the model. During download the controller shows the model status. In **Run details**, **On-device model ready** means this profile can use the model. If the model is already installed, the controller can go straight to ready.

If private setup fails with less than 22 GB free, the alert shows how much space the runner measured at setup. Opening a saved failure shows the original measurement. After freeing space, start the playtest again with the same sharing settings.

If the controller shows **On-device model unavailable**, open `chrome://on-device-internals` in another tab of that same window. Check **Model Status** for errors and **Broker State** for the **Gemma 4** Prompt API entry. The launcher already selects “Gemma 4 for Built-in AI” for this profile. If Chrome hides internal pages, enable them in `chrome://chrome-urls`. After resolving any hardware, storage or connection issue, restart First Five and retry. [Chrome troubleshooting](https://developer.chrome.com/docs/ai/get-started#troubleshoot_localhost) · [Hackathon model setting](https://firebasehybridaihackathon.devpost.com/details/faqs)

## Try a sample game

Run `node tests/fixtures/server.mjs` in a separate terminal with the environment variable `PORT` set to `4174`. On macOS/Linux, use `PORT=4174 node tests/fixtures/server.mjs`. In PowerShell, run `$env:PORT = '4174'` and then `node tests/fixtures/server.mjs`. Paste `http://127.0.0.1:4174/keyboard` into First Five and choose **Start playtest**. The two mouse games at `/tap-a` and `/tap-b` provide a working Help dialog and a deliberately stuck one.

## Verify your setup

- **Check the installation** with `npm run verify`. The headed Chrome test checks the browser’s actual availability response in a fresh profile. It verifies that setup stops when the model is unavailable and cancels any test download. The playtests use deterministic replies and need no Firebase account.
- **Check live on-device inference** with First Five closed. Run `node tools/hybrid-probe/run.mjs --device-only --profile=.first-five/profile --timeout=900000` from the repository root. Leave `FIRST_FIVE_PROBE_FAKE` unset. The probe uses the controller profile and requires ten screenshot decisions from the device. Allow extra time for a first download or model update by increasing the timeout in milliseconds.
- **Check cloud access** by completing a live playtest. For an App Check error, check the web app registration, site key and debug token. For a quota error, restore Gemini quota, reopen the saved run and click **Retry report**.

Retrying a report reuses finished plays. Cloud Gemini writes the report while Chrome prepares its local model for the section summaries. If the local model misses the summary deadline, the report uses the recorded evidence.

Run recordings and checkpoints are stored in `.first-five/runs/` in the project. Set `FIRST_FIVE_HOME` to choose another data directory. Both the launcher and `node bin/audit-run.ts <run-id>` use its `runs/` folder. To audit a different folder, pass it after the run ID. The local build includes the values used by the web SDK, including a configured debug token. Keep `.env`, `dist/`, recordings, and Chrome profiles private.

For independent first plays, a conditional hint, a directed test or a matched build comparison, follow the [portable controller guide](controller.md).
