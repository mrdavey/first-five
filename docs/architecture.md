# Architecture

First Five runs a React controller in a dedicated desktop Chrome profile. The Node launcher builds the Vite client, serves it on loopback, and gives the trusted controller page a Playwright bridge. A separate Chrome process opens each game attempt in a fresh context. The game receives ordinary keyboard and mouse input.

| Component | Responsibility |
| --- | --- |
| `src/contracts` | Shared records, input validation, inference routes and evidence references |
| `src/campaign` | Discover controls, plan distinct scenarios and record the results of each attempt |
| `src/inference` | Initialize Firebase AI Logic and App Check, apply frame-sharing policy and record SDK inference provenance |
| `src/investigator` | Review summaries in the cloud, optionally request one follow-up, validate citations and resume reporting |
| `src/runner` | Isolate game contexts, apply input, record WebM and PNG evidence, and store SQLite checkpoints |
| `src/controller` | Run setup, progress, saved attempts, report and replay |

With frame sharing off, screenshot decisions require on-device inference. Discovery and planning text prefer the local model. Cloud Gemini receives structured summaries for investigation and reporting. Opting into frame sharing permits cloud fallback for gameplay and selected images for investigation. Recordings stay local.

Discovery records each game's control descriptions and individual keyboard bindings. Pointer-only games can have an empty key list. Menus and gameplay use the inputs indicated by the current screen, learned controls, and user instructions.

After both discovery attempts, Nano uses the learned controls and applied inputs to create a fixed set of named moves. Each move refers to an available key, observed hold, wait, or recorded pointer target. The campaign saves the validated set in the planning checkpoint and reuses it for scored and follow-up attempts. Runs with no usable move set use the full player.

For routine play, the adapter asks the on-device model to choose a move or `review` with a Firebase response constraint. A selected move goes through the same browser input and evidence path as a full decision. The full player handles new targets, unclear frames, and terminal outcomes. It also checks the result of fixed pointer actions, failed inputs, unchanged frames, and repeated moves. The full player compares the before and after frames when reviewing a fixed move. For a fixed click, the adapter records how many pixels changed and where. If the only change is near the pointer, a completed attempt records that observation so a hover highlight cannot serve as evidence of a larger transition. Action traces identify fixed choices and reviews. Selection and fallback share one attempt deadline, and frame-to-input timing includes both calls.

The bridge checks the calling page, top-level frame, origin and path. Stopping a run releases held input and saves partial evidence. Reports link findings to recorded events and their paired frames. **Retry report** resumes from the last saved checkpoint.

The controller switches between setup, live play, and review. Live play follows the active service operation. Reopening a checkpoint goes straight to review, including its available recovery action. Expanding a finding or recorded attempt loads its local evidence and seeks the recording to the cited event.

## Progression play

The controller stores the optional `input.mode` with the run. Existing runs use the scenario planner. Progression runs reuse the same discovery, per-attempt browser isolation, evidence recording and cloud investigation. Scored attempts pursue a visible game ending with defaults of 100 model decisions and five minutes each. Stop, timeout, decision limit, an exactly frozen frame after 45 seconds of attempted inputs, explicit error and a model-reported terminal result remain distinguishable.

The Firebase on-device play model uses a JSON response constraint. The controller separately validates moves against allowed game keys, coordinates and duration bounds. A malformed reply prompts a fresh screenshot and a concise correction in the same context; repeated failure remains a model error. The controller confirms a claimed terminal state on a second frame. For progression it also reads visible result labels next to a visible replay control. A confirmed result ends the attempt before the next input and waits briefly for animated totals to settle before linking the game's score to its captured frame. Canvas-only games use the screenshot player for ending detection.

The runner records each input and its before/after frames independently, including inputs that share a model decision. Clicks, waits, menus, failed input and major frame changes return control to the player. Each new progress checkpoint includes a screenshot observation ID and a bounded record of applied inputs. The next attempt receives the highest readable final score and its route, or the latest model-reported checkpoint when a score is unavailable, along with recent endings. If a known menu input led into gameplay, the controller can reuse it once when Nano recognizes the same menu and the thumbnail matches. The new event references its source event. These are model observations to verify against the recording. Frame sharing and inference provenance use the same rules as scenario runs.
