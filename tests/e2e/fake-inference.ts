import type {
  DeviceStatus, InferenceAdapter, InferenceReply, InferenceRequest,
} from '../../src/contracts/index.ts';

/**
 * Deterministic stand-in for the two model locations. It sits behind the same
 * InferenceAdapter port and only replaces model responses: browser, storage,
 * recording and controller UI stay real. It never reads a fixture label; it
 * grounds its descriptions in the observedChange strings produced from real
 * before/after screenshots by the campaign player.
 */
export interface FakeInferenceConfig {
  deviceUnavailable?: boolean;
  actionDelayMs?: number;
  rejectOnce?: boolean;
  failReportOnce?: boolean;
  investigateTile?: boolean;
  startupMode?: boolean;
}

export interface FakeInferenceState {
  requests: number;
  leaks: string[];
  cloudFrameRequests: number;
  cloudOnlyCalls: number;
  playCalls: number;
  reportCalls: number;
}

const FORBIDDEN_LABELS = [
  'tap-a', 'tap-b', 'mouse-working', 'mouse-broken', 'planted',
  'defect', 'fixture', 'clean twin', 'bug',
];

// Coordinates of the visible Close control and a visible tile in the 960x640
// game viewport. A developer would read these off the screenshot; the double
// receives them as a visual estimate, never as a fixture hint.
const CLOSE = { x: 0.645, y: 0.448 };
const TILE = { x: 0.367, y: 0.291 };

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Mean luminance of a real captured frame, sampled exactly as a vision model would. */
async function luminance(base64: string, fx = 0.5, fy = 0.7): Promise<number> {
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 36;
  const context = canvas.getContext('2d')!;
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const x = Math.max(0, Math.min(56, Math.round(fx * 64) - 4));
  const y = Math.max(0, Math.min(28, Math.round(fy * 36) - 4));
  const pixels = context.getImageData(x, y, 8, 8).data;
  let total = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    total += 0.2126 * pixels[index]! + 0.7152 * pixels[index + 1]! + 0.0722 * pixels[index + 2]!;
  }
  return total / (pixels.length / 4);
}

export function readFakeConfig(search: string): FakeInferenceConfig {
  const params = new URLSearchParams(search);
  const number = (name: string) => {
    const value = Number(params.get(name));
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  return {
    deviceUnavailable: params.get('deviceUnavailable') === '1',
    actionDelayMs: number('actionDelayMs') ?? 180,
    rejectOnce: params.get('rejectOnce') === '1',
    failReportOnce: params.get('failReportOnce') === '1',
    investigateTile: params.get('investigateTile') === '1',
    startupMode: params.get('startupMode') === '1',
  };
}

export function createFakeInference(config: FakeInferenceConfig): {
  inference: InferenceAdapter;
  state: FakeInferenceState;
} {
  const state: FakeInferenceState = {
    requests: 0, leaks: [], cloudFrameRequests: 0, cloudOnlyCalls: 0,
    playCalls: 0, reportCalls: 0,
  };
  let deviceReady = false;
  let planCounter = 0;
  let rejected = false;
  const steps = new Map<string, number>();
  const stuck = new Map<string, boolean>();
  const previousImage = new Map<string, string>();

  function trace(request: InferenceRequest) {
    const source = request.route === 'cloud-only' || (request.allowCloudFrames && !deviceReady)
      ? 'cloud' : 'device';
    return {
      route: request.route,
      source,
      durationMs: 6,
      ...(source === 'cloud' ? { model: 'gemini-3.5-flash-lite' } : {}),
    } as const;
  }

  function reply(request: InferenceRequest, output: unknown): InferenceReply {
    return { output, trace: trace(request) };
  }

  function guard(request: InferenceRequest): void {
    state.requests++;
    if (request.route === 'cloud-only') state.cloudOnlyCalls++;
    if (request.purpose === 'play') state.playCalls++;
    if (request.purpose === 'report') state.reportCalls++;
    if ((request.purpose === 'follow-up' || request.purpose === 'report') &&
        request.input.frames.length > 0) {
      state.cloudFrameRequests++;
    }
    // Encoded screenshots are opaque bytes: scan only the human-readable fields.
    const serialized = JSON.stringify(request, function (key, value) {
      if (key === 'base64' && (this.mimeType === 'image/png' || this.mimeType === 'image/jpeg')) return undefined;
      return value;
    }).toLowerCase();
    // The post-investigation brief summarizes the completed report, which can
    // legitimately discuss a defect. Fixture identities stay private at every stage.
    const labels = request.purpose === 'report-brief'
      ? FORBIDDEN_LABELS.filter(label => label !== 'bug' && label !== 'defect') : FORBIDDEN_LABELS;
    const leaked = labels.filter((label) => serialized.includes(label));
    if (leaked.length) state.leaks.push(...leaked);
  }

  const inference: InferenceAdapter = {
    async prepareDevice(onStatus) {
      if (config.deviceUnavailable && !Reflect.get(window, '__deviceRecovered')) {
        const status: DeviceStatus = { state: 'unavailable' };
        deviceReady = false;
        onStatus(status);
        return status;
      }
      deviceReady = true;
      const status: DeviceStatus = { state: 'ready' };
      onStatus(status);
      return status;
    },

    async generate(request, signal) {
      guard(request);
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      if (request.purpose === 'play' && !request.allowCloudFrames && !deviceReady) {
        throw new Error('On-device model is unavailable. The screenshot was not sent to the cloud.');
      }

      if (request.purpose === 'demonstration') {
        if (!request.allowCloudFrames && !deviceReady && request.input.frames) throw new Error('Private demo frame leak.');
        return reply(request, { observed: Boolean(request.input.frames), effect: 'The game changed color.' });
      }
      if (request.purpose === 'review-controls') {
        return reply(request, { bindings: request.input.observations.map((row, observation) => ({
          observation, supported: true, effect: row.includes(' — ') ? row.split(' — ').slice(1).join(' — ') : row,
        })), objectives: [], questions: ['What does this control do during gameplay?'] });
      }
      if (request.purpose === 'discovery') {
        return reply(request, {
          controls: [
            'Arrow keys and W A S D move the player token one cell.',
            'Click visible buttons such as Help, Close and Reset.',
            'Click a tile on the grid to reveal it.',
          ],
          objectives: ['Reach the goal before the move budget runs out.', 'Find the star before the turns run out.'],
          triedPaths: ['Read the opening panel.', 'Close the panel and try a visible control.'],
          limitations: ['Only visible controls can be used.', 'A loss is an ordinary game outcome.'],
        });
      }

      if (request.purpose === 'learn-moves') {
        return reply(request, [{
          label: 'Close Help', input: request.input.candidates.find(candidate => candidate.action.type === 'click')?.id, expectedChange: 'The Help dialog closes.',
        }]);
      }

      if (request.purpose === 'plan') {
        const drafts = Array.from({ length: request.input.count }, () => ({
          description: `Scenario ${++planCounter}: read the opening state and use one visible control.`,
          observableOutcome: 'The game shows a visible response or a normal end state.',
        }));
        return reply(request, drafts);
      }

      if (request.purpose === 'play') {
        if (config.startupMode) {
          if (config.actionDelayMs) await delay(config.actionDelayMs);
          if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
          const centerLum = await luminance(request.input.image.base64, 0.5, 0.5);
          if (centerLum < 30) {
            return reply(request, {
              type: 'finish',
              outcome: 'loss',
              detail: 'Loading level assets...',
            });
          }
          if (centerLum < 130) {
            return reply(request, {
              type: 'act',
              action: { type: 'click', x: 0.5, y: 0.5 },
              expectedChange: 'Clicking Start enters live gameplay.',
              previousObservedChange: 'Loading finished and the Start control is visible.',
            });
          }
          if (centerLum > 200) {
            return reply(request, {
              type: 'act',
              action: { type: 'key', key: 'ArrowRight' },
              expectedChange: 'Moving right advances the round.',
              previousObservedChange: 'Live gameplay screen appeared.',
            });
          }
          return reply(request, {
            type: 'finish',
            outcome: 'loss',
            detail: 'Game over — ordinary round defeat after moving right.',
            previousObservedChange: 'The game displayed its ordinary Game over state.',
          });
        }

        const key = request.input.scenario.description;
        const step = steps.get(key) ?? 0;
        steps.set(key, step + 1);
        if (config.actionDelayMs) await delay(config.actionDelayMs);
        if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
        if (config.rejectOnce && !rejected && step === 0) {
          rejected = true;
          return reply(request, { type: 'unexpected', detail: 'not a decision' });
        }
        if (step === 0) {
          // Keep the pre-action frame; step 1 receives the frame after the click.
          previousImage.set(key, request.input.image.base64);
          return reply(request, {
            type: 'act',
            action: { type: 'click', x: CLOSE.x, y: CLOSE.y },
            expectedChange: 'The Help dialog closes and the board becomes reachable.',
          });
        }
        const before = previousImage.get(key);
        let dialogStayed = /matched/i.test(request.input.history.at(-1)?.observedChange ?? '');
        if (before) {
          // A dismissed dialog reveals a brighter board. A still-open dialog leaves
          // the frame dark, even when hovering the Close control changes a few pixels.
          const brightened = (await luminance(request.input.image.base64)) -
            (await luminance(before)) > 12;
          dialogStayed = !brightened;
        }
        stuck.set(key, dialogStayed);
        if (step === 1) {
          return reply(request, {
            type: 'act',
            action: { type: 'click', x: TILE.x, y: TILE.y },
            expectedChange: dialogStayed
              ? 'The board becomes reachable after the dialog closes.'
              : 'The clicked tile reveals its content.',
            previousObservedChange: dialogStayed
              ? 'The Help dialog stayed open after clicking Close; the frame did not change.'
              : 'The Help dialog closed and the tiles became visible.',
          });
        }
        const dialogStuck = stuck.get(key) ?? false;
        return reply(request, {
          type: 'finish',
          outcome: dialogStuck ? 'blocked' : 'loss',
          detail: dialogStuck
            ? 'The Help dialog remains open and the tiles cannot be reached.'
            : 'Played until the visible turn budget was spent.',
          previousObservedChange: dialogStuck
            ? 'Clicking Close left the Help dialog open; the tiles stayed covered.'
            : 'A tile was revealed and the game continued.',
        });
      }

      if (request.purpose === 'report-brief') return reply(request, { tested: 0, issues: 0, nextAction: 0 });
      if (request.purpose === 'review-progress') return reply(request, {
        state: 'uncertain', observation: 'The recorded inputs do not establish progress.', nextExperiment: 'Try another visible route.',
      });
      const attempts = request.input.attempts;
      const stuckEvents = attempts.flatMap((attempt) =>
        attempt.events
          .filter((event) => /stayed open|remains open|stayed covered/i.test(event.observedChange ?? ''))
          .map((event) => ({ kind: attempt.kind, id: event.id })));
      const firstStuck = stuckEvents[0];

      if (request.purpose === 'follow-up') {
        const previous = attempts.filter(a => a.kind === 'follow-up');
        if (config.investigateTile && firstStuck && previous.length === 1) {
          return reply(request, {
            basisAttemptId: previous[0]!.attemptId,
            description: 'Click a board tile while the overlay is visible.',
            observableOutcome: 'Check whether a tile behind the overlay accepts pointer input and changes color.',
            rationale: 'The previous play left the overlay visible. Its effect on board input is still unknown.',
          });
        }
        return reply(request, firstStuck ? {
          basisAttemptId: attempts.find(a => a.events.some(e => e.id === firstStuck.id))?.attemptId,
          description: 'Open a fresh game context and click Close on the Help dialog again.',
          observableOutcome: 'The dialog closes and the tiles become reachable, or the dialog stays open.',
          rationale: 'Confirm whether the repeated behaviour also happens in a fresh context.',
        } : null);
      }

      if (config.failReportOnce && state.reportCalls === 1) {
        throw new Error('Cloud report request timed out.');
      }

      const followUpStuck = stuckEvents.find((event) => event.kind === 'follow-up');
      const eventIds: string[] = firstStuck
        ? [firstStuck.id, ...(followUpStuck ? [followUpStuck.id] : [])]
        : [];
      return reply(request, {
        summary: firstStuck
          ? 'Most scenarios completed with ordinary outcomes; one repeated dialog behaviour is reproducible.'
          : 'All scenarios finished with ordinary game outcomes and no reproducible problem.',
        findings: firstStuck ? [{
          title: 'Help dialog stays open after Close',
          description: 'Clicking Close at the visible control leaves the Help dialog covering the board in a fresh context.',
          eventIds,
        }] : [],
        leads: [],
        limitations: ['Observations are limited to the visible game frames.'],
      });
    },
  };

  return { inference, state };
}
