import type { TestSpec, RunRequest } from './portable.ts';
export const exampleTestSpec: TestSpec =
{
  "schema": "TestSpec",
  "version": 1,
  "testId": "beacon-intro",
  "revision": 1,
  "question": "Can a newcomer activate the beacon?",
  "milestones": [
    {
      "id": "beacon-visible",
      "condition": "The beacon panel is visible.",
      "evidence": "observation"
    },
    {
      "id": "beacon-active",
      "after": "beacon-visible",
      "condition": "The panel changes from inactive to active after an applied input.",
      "evidence": "input-effect"
    }
  ],
  "hint": {
    "conditionId": "one-hint",
    "onMilestone": "beacon-visible",
    "text": "Try the switch beside the beacon."
  }
};
export const exampleRunRequest: RunRequest =
{
  "schema": "RunRequest",
  "version": 1,
  "requestId": "trial-beacon-a-01",
  "testDigest": "e50b1e97e30198024f016acdcbcdcebc2e7d5133bfacbfb3cc5725dd38349e8e",
  "mode": "independent",
  "conditionId": "unaided",
  "gameUrl": "https://game.example/preview",
  "build": { "id": "candidate-a", "source": "declared" },
  "viewport": { "width": 960, "height": 640 },
  "player": { "style": "novice", "route": "device-only" },
  "permissions": { "cloudFrames": false, "cloudText": false },
  "limits": {
    "scoredAttempts": 1,
    "maxFollowUps": 0,
    "maxAttemptMs": 300000,
    "maxDecisionsPerAttempt": 600,
    "maxInputsPerAttempt": 1200
  }
};

import type { EvidenceBundle } from './portable-evidence.ts';
import { ENGINE_VERSION } from './portable.ts';
const { gameUrl: _target, ...publicRequest } = exampleRunRequest;
export const exampleEvidenceBundle: EvidenceBundle = {
  schema: 'EvidenceBundle', version: 1, runId: 'run_trial-beacon-a-01', revision: 1, phase: 'stopped',
  engineVersion: ENGINE_VERSION, test: exampleTestSpec, request: publicRequest, attempts: [], media: [], mediaPolicy: 'omitted',
};
