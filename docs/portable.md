# Portable tests and evidence

The public entry point is [src/contracts/index.ts](../src/contracts/index.ts). The strict Zod schemas and their inferred TypeScript types are the versioned specification. All five records use schema version 1. Their versions are independent of local checkpoints and the controller bridge. Unknown fields and versions fail closed.

## Author a test

Use [beacon.test.json](../examples/beacon.test.json) and [beacon.request.json](../examples/beacon.request.json) as a compatibility pair. Replace the example domain with a game you can test. Use plain text and omit personal information. A condition without `visibleText` matches its literal caption, ignoring case and repeated spaces. For natural language descriptions, provide `visibleText` separately. Add `beforeText`, `key` or `failureText` for a specific input effect. Use `after` for a prerequisite and `startGate` for an exact visible caption that starts the play clock.

An independent player never sees the evaluation question. Directed mode requires a separate `playerBrief`. Set `conditionId` to `unaided` or the test's hint condition. With `alternate: true`, start unaided and specify up to 500 scored attempts **per condition**. Combine `hint.afterMs` and `hint.onMilestone` to require both triggers. Declare shared server progress with `sharedProgress: true`. A seed records a setting supplied to the game by the operator. The engine does not set the game's random generator.

Parse raw files with `parsePortableJson` before using `testSpecSchema` or `runRequestSchema`. Call `resolveRunInput(test, request)` before starting a campaign. It verifies the digest and returns the assignment with explicit sharing choices and resolved limits. Use `negotiate(request, capabilities)` to check configured routes and inputs. Configuration alone cannot prove that Chrome's model is ready. Increase the revision and recompute the digest when editing a test. A changed URL, build or condition requires a new request ID.

## Canonical bytes

Recursively sort keys by ascending UTF-16 code unit order, including integer-like names. Keep array order. Encode strings and numbers with JSON.stringify, with no whitespace or trailing newline. Hash UTF-8 bytes using SHA-256 and lowercase hexadecimal. Reject duplicate keys including escaped equivalents, non-finite numbers, unsafe integers and nesting beyond 64 levels.

| Input | Expected result |
| --- | --- |
| beacon.test.json | `e50b1e97e30198024f016acdcbcdcebc2e7d5133bfacbfb3cc5725dd38349e8e` |
| `{"5":-0,"11":[0.0000001,"🚀"]}` | Canonical text `{"11":[1e-7,"🚀"],"5":0}` |
| `{"k":1,"\\u006b":2}` | Duplicate key error |

## Follow a run

Attach `checkpointProgress(emit)` to `onCheckpoint`. Discard duplicate sequences. On a gap reload the durable snapshot and pass it as the second argument to `checkpointProgress` before continuing. Progress contains references and counts. Live frames stay inside the local controller.

For portable runs, `evidenceBundle(run)` projects saved observations and actions onto approved captions and verifies milestone links. `verifyEvidenceBundle(value)` also recomputes the test digest. `summarizeEvidence(bundle)` derives results from assigned slots, including unstarted attempts. A text-only bundle preserves recorded observations but cannot independently prove the original screen contents. Media is always an explicit selection. Do not share raw SQLite checkpoints.

## Command line

Bare `npm start` opens the controller. These commands work without Firebase credentials. Use `FIRST_FIVE_HOME` to isolate the local store. The controller and command line use the same default store.

```sh
node bin/first-five.ts --help
node bin/first-five.ts capabilities
node bin/first-five.ts validate examples/beacon.test.json
node bin/first-five.ts validate examples/beacon.test.json examples/beacon.request.json
```

For unattended execution, copy the request, set `gameUrl` and `requestId`, and set `player.route` to `adapter`. Keep the approved test and its digest together. Choose a trusted local module that default-exports the [InferenceAdapter](../src/contracts/ports.ts) interface. Its `prepareDevice` and `generate` methods must honor cancellation and sharing choices, return actual model provenance and send diagnostics only to stderr. The module runs as local code with access to the process. Review it before use. The game and the request cannot select a module. The desktop routes require the controller.

```sh
node bin/first-five.ts capabilities --adapter ./player.mjs
node bin/first-five.ts run examples/beacon.test.json ./request.json --adapter ./player.mjs
node bin/first-five.ts resume run_mytrial --adapter ./player.mjs
```

Progress and the final result use newline-delimited JSON on stdout. Exit 0 means success, 1 means execution failed, 2 means invalid input or conflict, 3 means an unavailable execution dependency, and 130 means interrupted. A game loss is a valid result. Reuse an ID to read its existing state. Interrupt with Ctrl+C, then resume the saved ID with the same adapter. Resume spends only unstarted slots. An interrupted play stays in the record. Portable runs finish with evidence and need no report retry.

## Review and retest

Preview the text and file names before saving. The default export omits media. Use frame IDs from observations. The preview lists recording IDs on stderr. Select a recording by evidence ID and a start and end offset in milliseconds. Clips require a system `ffmpeg` with libx264 on PATH. They are silent, at most 120 seconds long, and contain no source chapters or metadata. Check images and clips for sensitive content before sharing. The engine cannot redact text inside the game's pixels.

```sh
node bin/first-five.ts export run_mytrial
node bin/first-five.ts export run_mytrial --out ./first
node bin/first-five.ts export run_mytrial --frame evidence_frame1 --clip evidence_video1:250:3250 --out ./selected
node bin/first-five.ts inspect ./selected
node bin/first-five.ts compare ./first ./second
```

Use a new directory for each export. The manifest is limited to 32 MiB and selected media to 256 MiB total. The CLI verifies byte counts, SHA-256 hashes, ownership and links in a temporary directory before renaming it. Use `clipOffsetMs` to map a cited input to the selected clip. `inspect` and `compare` also accept standalone controller JSON with omitted media. Directory checksums detect accidental changes. Authenticate the source separately before trusting a received bundle.

For a retest, keep the test digest and execution settings. Change the target, build label and request ID. Export the new run to a separate directory. The comparison keeps declared labels separate from the game's observed X-Game-Version or X-Build-Id header. Missing model or build versions, uncontrolled seeds, mixed conditions and tester stops limit the result to a description.

## Verify the two entry points

Run `node --test --test-name-pattern='private controller and CLI' tests/controller/browser.integration.ts` with installed Chrome and Playwright's FFmpeg. The check uses a local beacon page, the same deterministic player replies and separate stores. It verifies that both exports attribute activation to the same input and screen change, even though each play creates fresh identifiers and timings. No provider credentials are needed.
