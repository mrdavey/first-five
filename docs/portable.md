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
