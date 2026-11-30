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

The bridge checks the calling page, top-level frame, origin and path. Stopping a run releases held input and saves partial evidence. Reports link findings to recorded events and their paired frames. **Retry report** resumes from the last saved checkpoint.

The controller switches between setup, live play, and review. Live play follows the active service operation. Reopening a checkpoint goes straight to review, including its available recovery action. Expanding a finding or recorded attempt loads its local evidence and seeks the recording to the cited event.
