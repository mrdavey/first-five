# Set up First Five as a coding agent

Carry out these steps in the checkout containing this file. The goal is a working local controller with a game URL ready to test. Use the user's game if supplied, or start the included keyboard game. A live playtest also uses Cloud Gemini quota. Start one when the user asks for a playtest.

## Prepare the machine

1. From the repository root, check `node --version`, `npm --version` and the installed desktop Google Chrome version. Use Node 24.x (24.7 or later) and Chrome 158 or later. Use the machine's existing version manager or installer for missing prerequisites. The controller needs a graphical desktop. Default playtests require Gemini Nano in the launcher's Chrome profile. Its first download needs an unmetered connection and at least 22 GB free on the profile volume. Choosing **Start playtest** in the controller can start the download. [Download and check Gemini Nano](setup.md#download-and-check-gemini-nano)
2. Run `npm ci` for a fresh checkout or changed lockfile. Reuse dependencies already installed from the current lockfile. Run `npx playwright install ffmpeg` for Playwright's pinned recorder.
3. Run `npm run verify` before starting the controller. If this checkout already has a controller open, use a temporary copy of the same source and lockfile for verification, since the build writes to the served `dist/` directory. This check exercises the build and real Chrome with deterministic model responses. You can finish this step while waiting for Firebase access. If a check fails, identify the failing step and repair local setup issues before retrying.

## Reuse or complete Firebase configuration

Check which required settings the launcher can read. Run this from the repository root. It prints only missing field names.

```sh
node --input-type=module -e "
import { readPublicFirebaseEnv } from './scripts/firebase-env.ts';
const env = await readPublicFirebaseEnv('.');
const fields = ['FIREBASE_API_KEY', 'FIREBASE_AUTH_DOMAIN', 'FIREBASE_PROJECT_ID',
  'FIREBASE_APP_ID', 'APP_CHECK_SITE_KEY'].map(name => 'FIRST_FIVE_' + name);
const missing = fields.filter(name => (env.get(name) ?? 'YOUR_').startsWith('YOUR_'));
console.log(missing.length ? missing.join(', ') : 'All required fields present');
"
```

If all fields are present for the intended project, keep the existing provider and debug-token settings and proceed to launch. Only a live run verifies cloud access.

If fields are missing, complete the following steps.

1. Preserve existing entries and shell overrides. Create `.env` from [the example](../.env.example) only if the file is absent. Restrict it to the current user where supported. Keep values out of chat, terminal output and Git.
2. Reuse the user's intended Firebase project and First Five web app. If the project is ambiguous, ask which project to use. With an authenticated Firebase CLI, run `firebase apps:list WEB --project PROJECT_ID`. Use `firebase apps:sdkconfig WEB APP_ID --project PROJECT_ID --json` with stdout captured privately. Map its web configuration into the missing fields using the [field table](setup.md#connect-firebase-once). Substitute the actual IDs in both commands.
3. If this is a new setup, enable Firebase AI Logic with the Gemini Developer API and register a web app in the selected project using available authorized tools. Configure App Check for that same app. The [App Check instructions](setup.md#configure-firebase-app-check) cover v3, Enterprise and local debug tokens. Only the public site key belongs in the site-key field. A registered debug token, when needed, goes in the private local environment.
4. If sign-in or an owner-only action blocks progress, give the user the exact console screen, action and local field to fill. Ask them to confirm when done. Continue independent local work and rerun the field check afterward. Leave any billing decision to the project owner.

## Launch and hand off

1. Use the supplied playable game URL, starting its development server if it is part of the user's request. Otherwise start the [sample game](setup.md#try-a-sample-game) in a separate process and check that `http://127.0.0.1:4174/keyboard` responds. If 4174 is occupied, choose another free port for the sample and use its actual URL.
2. Reuse a running controller for this checkout if its configuration is current. Otherwise run `npm start` from the repository root and wait for `First Five opened` in its output. It opens the controller in a dedicated Chrome window on port 4173. After editing configuration, restart the launcher when its current run is idle. If another application owns 4173, identify it and ask the user to free the port. Keep the launcher and sample server running for the user.
3. If you can control the launcher's Chrome window, enter the game URL there. For a short live test, use one scored scenario unless the user specified a count. New runs start with frame sharing on. Follow the user’s choice and turn it off for local-only screenshots. When asked to run a playtest, choose **Start playtest**. The player reads the on-screen directions and tries controls in two discovery plays. If the user supplied directions, put them in **Control hints (optional)** under **Test settings**. Use **Demonstrate play** if the user wants to show controls themselves. If the request is only to prepare the controller, leave the game URL ready.
4. Report the game URL, whether the controller opened, which checks passed, and any remaining user action. Distinguish installation verification from observed device inference or a completed cloud report. The [device probe](setup.md#verify-your-setup) is available when on-device verification is requested and the controller profile is idle. To restart First Five later, use `npm start`.
