# Project instructions

## First Five

- From the repository root, use Node.js 24.7 or later on the 24.x LTS line, installed desktop Google Chrome 158 or later, and Playwright's pinned FFmpeg (`npx playwright install ffmpeg`).
- Run `npm ci` and `npm run verify` to execute TypeScript checks, static lint, Node unit tests, the Vite production bundle, fixture self-checks, and real-Chrome runner, controller, and 20-scenario end-to-end integration tests. `npm run verify` uses deterministic model stand-ins for browser E2E checks and requires no Firebase credentials.
- Keep Chrome model setup separate from live inference verification. Test missing or unavailable APIs, cancellation and private requests with the Firebase binding. Use the [device-only probe](docs/setup.md#verify-your-setup) to confirm ten real screenshot decisions before reporting local model readiness.
- GitHub runs `npm run verify:ci`, fixture self-checks and deterministic Chrome integrations. Keep browser-independent tests in `tests/**/*.test.ts` and Chrome campaigns in `tests/e2e/*.integration.ts` so new cases run in the appropriate suite.
- Follow [the agent setup guide](docs/agent-setup.md) when asked to configure or start First Five. Reuse the existing local `.env`. [The manual setup guide](docs/setup.md) covers Firebase registration and the first playtest.
- Use React and Vite for the controller, Playwright with installed Chrome for game input and recording, and Firebase AI Logic (`firebase@12.19.0`) in the controller for device-preferred, device-only, and cloud-only inference. Keep Node-only code out of the client bundle.
- For shared runs with a saved 500 or 1000 ms interval, prefer Gemini Decision 2 for grounded play choices. Keep `FIRST_FIVE_DECISIONS_API_KEY` in Node. Send one current frame per decision through the trusted bridge, respect Stop, and use the existing player for review. Preserve private and legacy behavior. Count provider usage separately from adapter requests.
- Import shared records, ports and runtime validators from `src/contracts/index.ts`. Update the matching examples and contract tests when persisted records or interfaces change. See `docs/architecture.md` for the runtime boundaries, privacy policy, and run lifecycle.
- Keep player behavior game-agnostic. Derive controls, goals, and input choices from the current game and the user’s instructions. Keep title-specific behavior in fixtures.
- Start playtests from the game URL and optional control hints. Direct starts use two autonomous discovery plays to learn from the screen. Offer a human demonstration as an optional path with one discovery play to check the reviewed controls. Keep demonstrating opens the same game in a fresh context. Recheck proposed bindings against their observations and keep player clarifications. Save cumulative lessons for the game URL with each run checkpoint. Keep raw demonstration frames transient and respect frame-sharing consent. Saved report retries reuse their checkpoint.
- Ground menu choices in the current screenshot, visible captions, scenario goal and saved player notes. Keep canvas text recognition local to the runner.
- Build fixed moves on-device after discovery. Bind them to learned keys or observed inputs, persist them with the run, and use the full player for review.
- Keep the local controller artwork and fonts in the Vite bundle. Check URL validation, settings, sharing choices and replay controls on desktop and narrow screens.
- Keep the controller focused on the current task: setup, live play, or review. Frame sharing defaults on for new runs. Show its effect before Start, honor opt-out, and keep older checkpoints without a saved setting local-only. Place cited evidence with its finding.
- Default new playtests to adaptive progression. Ground goals in the current game and finished attempts, reacquire targets on fresh layouts and retain explicit scenario mode for short tests.
- Preserve the source frame for a quoted goal. Count a gameplay binding after its input is applied during play and an after-frame is recorded. Keep local context retries bounded and distinguish an on-device report brief from its evidence fallback.
- Delete selected history checkpoints and their run folders together. Preserve shared game lessons and keep history management outside live play.
- Keep metrics local, distinguish host and runner measurements, and count inference requests once across multi-action decisions and report retries. Label deterministic actions as local rules. Compare latency on the first applied input of a scored decision and separate model and rule samples.
- Derive answers per scenario from finished evidence. Count a repeated question once for throughput. Verify every citation and compute report totals from recorded rounds.
- Preserve the first adaptive play for the visible objective. Reserve control trials across workers. After an inconclusive landmark, prefer unassigned gameplay controls on alternative plays. Require a paired visible effect before learning from a selector click. Reacquire numbered targets from each frame. Bound local repetitions to two and return to visual review on a mismatch. A recovery hint alone cannot establish a defect.
- Keep video interpretation optional. Require explicit text and frame permissions and a closed recording. Match every proposed control effect to a recorded gameplay wait and key before using it.
- Keep discovery sequential. Queue scored scenarios within one run, merge checkpoints by attempt ID, and share only finished plays as hints.
- Give each attempt a fresh browser context. Keep models on visible game frames and ordinary input. Persist partial evidence after Stop and retry cloud reporting from saved checkpoints.
- Reserve follow-ups sequentially within the saved run budget. Keep earlier follow-up evidence available to the cloud report and the local brief. Report retries must reuse completed attempts.
- Keep default progression questions, landmark routes and action lessons traceable to completed plays. Reacquire landmarks across layouts. Use observed timing for variations and full review when a familiar move stops working.
- Keep obstruction comparisons within the saved follow-up and frame-sharing settings. Count inconclusive trials in the denominator. Pin comparable prior-run aggregates before cloud synthesis; distinguish tester stops from game results.
- Keep progression memory tied to a visible observation and applied inputs. Preserve the per-action evidence when multiple inputs share a decision.
- Keep local profiles (`.first-five/`), run media (`runs/`), demo video renders, and live configuration (`.env`) out of Git. Use the SDK-reported `response.inferenceSource` for Firebase provenance and verified event references for report citations.

- Apply the discovery and shared lesson rules above to adaptive play. [Portable trials](docs/independent-play.md) start independently. Keep the evaluator and undelivered hints out of every player prompt. Test serial and concurrent execution, cancelled input release and evidence ownership. Keep CLI and controller behaviour aligned through the [portable contract](docs/portable.md).
- Check both frame and text permission on every remote route, including resumed work. Follow [the benchmark protocol](docs/model-routing.md) for live comparisons. Follow the [source release checks](docs/source-releases.md) before publishing.

## Engineering and documentation

Include meaningful regression tests with every feature and run the affected checks. Maintain CI (`.github/workflows/ci.yml`) for relevant tests, linting, type checks, and builds using verified project commands; prefer existing CI, or GitHub Actions for new GitHub projects.
Keep documentation and this AGENTS.md current with implementation. Periodically compare documentation with code at major milestones and before releases. Maintain `README.md` for setup, running, testing, and troubleshooting, a safe `.env.example` for public Firebase web configuration, `docs/architecture.md` for architecture decisions, and `docs/submission/` for competition packaging and attributions. Reuse existing equivalents and avoid empty scaffolding.
For interfaces, extend existing design systems and shared components before adding competing patterns or dependencies. Verify main flows in a real browser at desktop and mobile sizes, including keyboard navigation and relevant loading, empty, error, and success states. Fix observed issues and report verification blockers.

## Completion and commits

Use Git for project version control and GitHub as the default remote host. During local project setup, initialize Git at the active project root if it is outside an existing repository. Respect repository and worktree boundaries, avoid nested repositories, and keep secrets and generated artifacts out of version control.

Complete the requested behavior through integration and relevant validation. Fix failures caused by the change and rerun affected checks; repeat passing checks only when new changes or unresolved concerns justify it. Report concrete blockers and continue independent work where possible.
After every completed feature integration, create a local Git commit unless the user explicitly asks to defer it. Review the diff and stage only the intended completed code, tests, and documentation. Preserve unrelated, pre-staged, incomplete, or concurrently edited work. Use the git-commit-complete-changes skill when available.
Use a relevant imperative subject and a body explaining what changed, why, validation results, and material limitations. Report the commit hash and subject, or the concrete blocker. This rule does not authorize pushing or deployment.
