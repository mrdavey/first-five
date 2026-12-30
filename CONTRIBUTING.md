# Contributing to First Five

Use Node 24.7 or later on the 24.x line, desktop Chrome 158 or later and the lockfile. Install with `npm ci` and `npx playwright install ffmpeg`. Run `npm run verify` from the project root. The deterministic checks use simulated model replies.

## Fixtures

Serve games locally through `tests/fixtures/server.mjs`. Give each build a neutral URL, a reproducible seed and an observable outcome. Add a healthy control for planted defects. Keep seeds, build labels and expected results outside the player prompt. Use browser-independent assertions in `tests/**/*.test.ts` and real input and evidence checks in `tests/e2e/*.integration.ts`. Include a case that fails if the tested behavior regresses.

| Fixture | Behavior |
| --- | --- |
| keyboard | Movement and fresh starts |
| tap-a, tap-b | Successful and stuck help dismissal |
| relay-a, relay-b | Progress and a failed transfer |
| track-a, track-b | Simultaneous keys and release |
| drag | Dragging a tile to a visible dock |

## Model adapters

Implement the inference port in `src/contracts/ports.ts`. Accept the abort signal, honor the saved permissions and return the actual inference source. Keep credentials on the provider side of the trusted boundary. Test malformed responses, late cancellation and opted-out sessions with a deterministic binding. Run shared contract tests and verify the adapter through a real campaign. Inspect the [routing guide](docs/model-routing.md) for provider metrics and live benchmarking.

## Reproductions

Include the commit, Node and Chrome versions, operating system, fixture and seed. List the exact inputs, expected visible effect, actual result and smallest relevant event references. Attach only sanitized evidence you have permission to share. Use the [security reporting instructions](SECURITY.md) for confidential issues.
