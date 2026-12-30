# Model routing and play benchmarks

Frame sharing permits a visual cloud player. Text sharing permits sending instructions, game text and recorded observations. Older checkpoints without a text permission keep their existing reporting behavior. Turning text sharing off keeps the current prompts on the device and finishes with saved evidence. Retry reads the saved permission.

Decision 2 requires explicit frame sharing, text permission, a configured Node API key and a saved 500 or 1,000 ms interval. The bridge sends the current frame, short context and listed choices. Both confidence scores must reach 0.60. Ambiguous answers return to full review. The default deadline is 1,200 ms. A timeout needs a fresh frame. Three consecutive provider failures pause requests for 30 seconds. Saved metrics distinguish provider responses, reasons for fallback and reported input tokens. Missing token counts remain unknown.

The deadline includes reading the response body. An expired frame is discarded even when the provider returns a late answer or rate limit. Any input tokens reported in a late answer still count. A prior cancellation stays cancelled and does not count toward the failure pause.

## Paired live benchmark

From the repository root, use the same Chrome installation and a prepared local benchmark profile across the entire comparison. Set FIRST_FIVE_DECISIONS_API_KEY in the Node environment and run:

```sh
node tools/hybrid-probe/live-decisions.mjs --live
```

The command sends fixture screenshots and game text to the configured Decisions provider and may incur charges. The full player and both decision intervals use the same device-only full-review fallback and local evidence audit. The baseline command `node tools/hybrid-probe/campaign.mjs` remains device-only. No live calls run in CI.

The harness rotates route order, separates warm-up layouts and records 20 paired campaigns per variant by default. Each arm gets fresh fixture servers and stores. The protocol records seeds, sample size and acceptance thresholds before play. Raw runs and results remain under `.first-five/benchmarks`. The results file contains per-arm aggregates with the scheduled denominator, matched layout counts, missing trials, unaudited reports and pooled median and p95 latencies. An interrupted matrix has missing trials. Count all planned scored slots in the denominator and require a complete matrix before promotion. Use `TRIALS=1` for a smoke check.

Inspect replays for confirmed effects and disagreements. Require 18/20 campaigns to reach each variant, at least 90% recall for reached planted failures, zero healthy false findings and under 5% model or browser stops. For a latency claim, pool the scored model samples from the per-game result files. Require at least 25% lower p95 and preserve reach and distinct verified questions per active minute. Report rule latency separately and disclose missing token usage and unknown provider build IDs. Keep the route optional until the full comparison passes.

Firebase SDK call counts include selectors, visual reviews and recovery attempts. They record the SDK-reported source and reported input and output tokens separately from logical adapter requests. Unknown usage stays unmetered.
