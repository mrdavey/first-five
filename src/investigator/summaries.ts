import {
  getReportCoverage, isRecordId, resolveReplayEvidence, selectCloudEvidenceAttempts,
} from '../contracts/index.ts';
import type {
  ActionEvent, AttemptId, AttemptKind, AttemptRecord, AttemptSummary, EvidenceId, EvidenceReader,
  EventId, ImageMimeType, InvestigationInput, ModelImage, ReplayEvidence, RunId, RunRecord,
  Scenario,
} from '../contracts/index.ts';
import type {
  EligibleReportEvent, FrameEvidence, FrameLoader, SynthesisInvestigationInput,
} from './types.ts';

export const DEFAULT_MAX_SELECTED_EVENT_PAIRS = 8;
export const DEFAULT_MAX_SUMMARY_TEXT_LENGTH = 500;

const DATA_IMAGE_PATTERN = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=\s]+)$/i;

export function compactSummaryText(value: string, maxLength = DEFAULT_MAX_SUMMARY_TEXT_LENGTH): string {
  const normalized = value.trim().replace(/\s+/g, ' ');
  if (normalized.length <= maxLength) return normalized;
  if (maxLength <= 3) return normalized.slice(0, maxLength);
  return `${normalized.slice(0, maxLength - 3).trimEnd()}...`;
}

function isOwnedFollowUpAttempt(run: RunRecord, attempt: AttemptRecord): boolean {
  if (run.followUp.status !== 'completed' && run.followUp.status !== 'requested') {
    return false;
  }
  return (
    attempt.id === run.followUp.request.attemptId &&
    attempt.scenarioId === run.followUp.request.scenario.id
  );
}

function isEligibleAttemptForKind(
  run: RunRecord,
  attempt: AttemptRecord,
  scenario: Scenario | undefined,
  allowedKinds: ReadonlySet<AttemptKind>,
): scenario is Scenario {
  if (!attempt.outcome || !scenario || !allowedKinds.has(scenario.kind)) {
    return false;
  }
  if (scenario.kind === 'follow-up' && !isOwnedFollowUpAttempt(run, attempt)) {
    return false;
  }
  return true;
}

function hasOwnedReplayEvidence(
  attempt: AttemptRecord,
  event: ActionEvent,
  replay: ReplayEvidence | null,
): replay is ReplayEvidence {
  if (!replay) return false;
  if (
    replay.attemptId !== attempt.id ||
    replay.event.id !== event.id ||
    replay.before.attemptId !== attempt.id ||
    replay.after.attemptId !== attempt.id ||
    replay.video.attemptId !== attempt.id ||
    replay.before.kind !== 'frame' ||
    replay.after.kind !== 'frame' ||
    replay.video.kind !== 'video' ||
    replay.before.id === replay.after.id
  ) {
    return false;
  }
  if (!event.afterObservationId) return false;
  const beforeObs = attempt.observations.find((obs) => obs.id === event.beforeObservationId);
  const afterObs = attempt.observations.find((obs) => obs.id === event.afterObservationId);
  if (!beforeObs || !afterObs || beforeObs.id === afterObs.id || beforeObs.frameId === afterObs.frameId) {
    return false;
  }
  return replay.before.id === beforeObs.frameId && replay.after.id === afterObs.frameId;
}

/**
 * Collects the unambiguous ordered set of saved actions eligible for cloud report citations:
 * completed scored and owned follow-up attempts only, applied actions with valid seek offsets,
 * and distinct paired frames plus playable video owned by the same attempt.
 */
export function collectEligibleReportEvents(run: RunRecord): Map<EventId, EligibleReportEvent> {
  const allowedKinds = new Set<AttemptKind>(run.endedEarly ? ['discovery', 'scored', 'follow-up'] : ['scored', 'follow-up']);
  const scenariosById = new Map(run.scenarios.map((scenario) => [scenario.id, scenario]));
  const seenAttemptIds = new Set<AttemptId>();
  const eligible = new Map<EventId, EligibleReportEvent>();

  for (const attempt of run.attempts) {
    if (seenAttemptIds.has(attempt.id)) continue;
    seenAttemptIds.add(attempt.id);

    const scenario = scenariosById.get(attempt.scenarioId);
    if (!isEligibleAttemptForKind(run, attempt, scenario, allowedKinds)) continue;

    for (const event of attempt.events) {
      if (
        !isRecordId('event', event.id) ||
        event.result !== 'applied' ||
        !Number.isFinite(event.videoOffsetMs) ||
        event.videoOffsetMs < 0
      ) {
        continue;
      }
      const replay = resolveReplayEvidence(run, event.id);
      if (!hasOwnedReplayEvidence(attempt, event, replay)) continue;

      eligible.set(event.id, {
        eventId: event.id,
        attemptId: attempt.id,
        scenarioId: scenario.id,
        kind: scenario.kind,
        replay,
      });
    }
  }

  return eligible;
}

function summarizeEvent(
  event: ActionEvent,
  maxTextLength: number,
): AttemptSummary['events'][number] {
  return {
    id: event.id,
    action: event.action,
    expectedChange: compactSummaryText(event.expectedChange, maxTextLength),
    ...(event.observedChange
      ? { observedChange: compactSummaryText(event.observedChange, maxTextLength) }
      : {}),
    result: event.result,
    inference: event.inference,
  };
}

/** Builds compact summaries covering every completed attempt matching the requested scenario kinds. */
export function summarizeAttempts(
  run: RunRecord,
  kinds: readonly AttemptKind[],
  maxTextLength = DEFAULT_MAX_SUMMARY_TEXT_LENGTH,
  options?: { eligibleEvents?: ReadonlyMap<EventId, EligibleReportEvent> },
): AttemptSummary[] {
  const allowedKinds = new Set<AttemptKind>(kinds);
  const scenariosById = new Map(run.scenarios.map((scenario) => [scenario.id, scenario]));
  const seenAttemptIds = new Set<AttemptId>();
  const summaries: AttemptSummary[] = [];
  const eligibleEvents = options?.eligibleEvents;

  for (const attempt of run.attempts) {
    if (seenAttemptIds.has(attempt.id)) continue;
    seenAttemptIds.add(attempt.id);

    const scenario = scenariosById.get(attempt.scenarioId);
    if (!isEligibleAttemptForKind(run, attempt, scenario, allowedKinds)) continue;
    if (!attempt.outcome) continue;

    const events = eligibleEvents
      ? attempt.events.filter((event) => eligibleEvents.get(event.id)?.attemptId === attempt.id)
      : attempt.events;

    summaries.push({
      attemptId: attempt.id,
      scenarioId: scenario.id,
      kind: scenario.kind,
      description: compactSummaryText(scenario.description, maxTextLength),
      observableOutcome: compactSummaryText(scenario.observableOutcome, maxTextLength),
      stopReason: attempt.outcome.stopReason,
      observedOutcome: compactSummaryText(attempt.outcome.observedOutcome, maxTextLength),
      events: events.map((event) => summarizeEvent(event, maxTextLength)),
    });
  }

  return summaries;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function isSupportedImageMimeType(value: string): value is ImageMimeType {
  return value === 'image/jpeg' || value === 'image/png';
}

/** Creates a browser-compatible FrameLoader backed by EvidenceReader URLs. */
export function createEvidenceFrameLoader(evidence: EvidenceReader): FrameLoader {
  return async (runId: RunId, frame: FrameEvidence, signal?: AbortSignal): Promise<ModelImage | null> => {
    signal?.throwIfAborted();
    const url = await evidence.evidenceUrl(runId, frame.id);
    signal?.throwIfAborted();

    const inlineMatch = DATA_IMAGE_PATTERN.exec(url.trim());
    if (inlineMatch) {
      const rawMime = inlineMatch[1]?.toLowerCase() ?? '';
      const rawBase64 = (inlineMatch[2] ?? '').replace(/\s+/g, '');
      if (!isSupportedImageMimeType(rawMime) || rawBase64.length === 0) return null;
      return { mimeType: rawMime, base64: rawBase64 };
    }

    const response = await fetch(url, { ...(signal ? { signal } : {}) });
    if (!response.ok) return null;

    const headerType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    const mimeType = headerType && isSupportedImageMimeType(headerType) ? headerType : frame.mimeType;
    const bytes = new Uint8Array(await response.arrayBuffer());
    signal?.throwIfAborted();
    if (bytes.byteLength === 0) return null;

    return {
      mimeType,
      base64: bytesToBase64(bytes),
    };
  };
}

interface CandidatePair {
  replay: ReplayEvidence;
  attempt: AttemptRecord;
  kind: AttemptKind;
  priority: number;
}

function normalizeComparisonText(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ');
}

function hasUnexpectedSignal(event: ActionEvent, attempt: AttemptRecord): boolean {
  if (event.observedChange) {
    const expected = normalizeComparisonText(event.expectedChange);
    const observed = normalizeComparisonText(event.observedChange);
    if (observed.length > 0 && observed !== expected) return true;
  }
  const stopReason = attempt.outcome?.stopReason;
  return stopReason === 'blocked' || stopReason === 'no-progress' || stopReason === 'decision-limit' ||
    stopReason === 'time-limit' || stopReason === 'model-error' || stopReason === 'browser-error';
}

function rankReplayableCandidates(
  run: RunRecord,
  kinds: readonly AttemptKind[],
  eligibleEvents?: ReadonlyMap<EventId, EligibleReportEvent>,
): CandidatePair[] {
  const allowedKinds = new Set<AttemptKind>(kinds);
  const scenariosById = new Map(run.scenarios.map((scenario) => [scenario.id, scenario]));
  const seenAttemptIds = new Set<AttemptId>();
  const perAttemptCandidates: CandidatePair[][] = [];

  for (const attempt of run.attempts) {
    if (seenAttemptIds.has(attempt.id)) continue;
    seenAttemptIds.add(attempt.id);

    const scenario = scenariosById.get(attempt.scenarioId);
    if (!isEligibleAttemptForKind(run, attempt, scenario, allowedKinds)) continue;

    const attemptItems: CandidatePair[] = [];
    for (const event of attempt.events) {
      let replay: ReplayEvidence | null = null;
      if (eligibleEvents) {
        const verified = eligibleEvents.get(event.id);
        if (!verified || verified.attemptId !== attempt.id) continue;
        replay = verified.replay;
      } else {
        const resolved = resolveReplayEvidence(run, event.id);
        if (!hasOwnedReplayEvidence(attempt, event, resolved)) continue;
        replay = resolved;
      }

      const unexpected = hasUnexpectedSignal(event, attempt);
      let priority = 10;
      if (scenario.kind === 'follow-up') priority += 40;
      if (unexpected) priority += 20;
      attemptItems.push({ replay, attempt, kind: scenario.kind, priority });
    }

    if (attemptItems.length > 0) {
      attemptItems.sort((left, right) => right.priority - left.priority);
      perAttemptCandidates.push(attemptItems);
    }
  }

  // Spread selections across distinct attempts first (highest-priority attempts first),
  // then include remaining events in priority order if capacity remains.
  perAttemptCandidates.sort(
    (left, right) => (right[0]?.priority ?? 0) - (left[0]?.priority ?? 0),
  );

  const ordered: CandidatePair[] = [];
  let depth = 0;
  let addedAtDepth = true;
  while (addedAtDepth) {
    addedAtDepth = false;
    for (const group of perAttemptCandidates) {
      const candidate = group[depth];
      if (candidate) {
        ordered.push(candidate);
        addedAtDepth = true;
      }
    }
    depth++;
  }

  return ordered;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof DOMException && error.name === 'AbortError';
}

function isValidModelImage(image: ModelImage | null | undefined): image is ModelImage {
  return Boolean(
    image &&
    isSupportedImageMimeType(image.mimeType) &&
    typeof image.base64 === 'string' &&
    image.base64.trim().length > 0,
  );
}

/**
 * Selects paired before/after frames for cloud Gemini only when frame sharing is authorized.
 * Returns an empty list without touching frame storage when `allowCloudFrames` is false.
 */
export async function selectInvestigationFrames(options: {
  run: RunRecord;
  kinds: readonly AttemptKind[];
  eligibleEvents?: ReadonlyMap<EventId, EligibleReportEvent>;
  loadFrame?: FrameLoader;
  cachedFrames?: ReadonlyMap<EvidenceId, ModelImage>;
  maxEventPairs?: number;
  signal?: AbortSignal;
}): Promise<InvestigationInput['frames']> {
  const {
    run,
    kinds,
    eligibleEvents,
    loadFrame,
    cachedFrames,
    maxEventPairs = DEFAULT_MAX_SELECTED_EVENT_PAIRS,
    signal,
  } = options;

  if (!run.input.allowCloudFrames || maxEventPairs <= 0 || (!loadFrame && !cachedFrames?.size)) {
    return [];
  }

  const candidates = rankReplayableCandidates(run, kinds, eligibleEvents);
  const selected: InvestigationInput['frames'] = [];
  let pairsIncluded = 0;

  const resolveImage = async (frame: FrameEvidence): Promise<ModelImage | null> => {
    signal?.throwIfAborted();
    const cached = cachedFrames?.get(frame.id);
    if (isValidModelImage(cached)) return cached;
    if (!loadFrame) return null;
    try {
      const loaded = await loadFrame(run.id, frame, signal);
      return isValidModelImage(loaded) ? loaded : null;
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      return null;
    }
  };

  for (const { replay } of candidates) {
    if (pairsIncluded >= maxEventPairs) break;
    signal?.throwIfAborted();

    const [beforeImage, afterImage] = await Promise.all([
      resolveImage(replay.before),
      resolveImage(replay.after),
    ]);
    if (!beforeImage || !afterImage) continue;

    selected.push(
      { eventId: replay.event.id, when: 'before', image: beforeImage },
      { eventId: replay.event.id, when: 'after', image: afterImage },
    );
    pairsIncluded++;
  }

  return selected;
}

export async function buildSynthesisInput(options: {
  run: RunRecord;
  loadFrame?: FrameLoader;
  cachedFrames?: ReadonlyMap<EvidenceId, ModelImage>;
  maxEventPairs?: number;
  maxSummaryTextLength?: number;
  signal?: AbortSignal;
}): Promise<{
  input: SynthesisInvestigationInput;
  eligibleEvents: Map<EventId, EligibleReportEvent>;
}> {
  const {
    run,
    loadFrame,
    cachedFrames,
    maxEventPairs,
    maxSummaryTextLength,
    signal,
  } = options;

  if (!run.knowledge) {
    throw new Error('Discovery knowledge is required before cloud investigation.');
  }

  const kinds: readonly AttemptKind[] = run.endedEarly ? ['discovery', 'scored', 'follow-up'] : ['scored', 'follow-up'];
  const allEligibleEvents = collectEligibleReportEvents(run);
  const coverage = getReportCoverage(run);
  const attempts = summarizeAttempts(run, kinds, maxSummaryTextLength, {
    eligibleEvents: allEligibleEvents,
  });
  const frames = await selectInvestigationFrames({
    run,
    kinds,
    eligibleEvents: allEligibleEvents,
    ...(loadFrame ? { loadFrame } : {}),
    ...(cachedFrames ? { cachedFrames } : {}),
    ...(maxEventPairs !== undefined ? { maxEventPairs } : {}),
    ...(signal ? { signal } : {}),
  });
  const selectedAttempts = selectCloudEvidenceAttempts({
    knowledge: run.knowledge,
    coverage,
    attempts,
    frames,
  });
  const eligibleEventIds = selectedAttempts.flatMap((summary) =>
    summary.events.map((event) => event.id),
  );
  const eligibleEvents = new Map<EventId, EligibleReportEvent>();
  for (const id of eligibleEventIds) {
    const entry = allEligibleEvents.get(id);
    if (entry) eligibleEvents.set(id, entry);
  }

  return {
    input: {
      knowledge: run.endedEarly ? { ...run.knowledge, limitations: [...run.knowledge.limitations,
        `The player ended this run early. The planned budget was ${run.limits.scoredAttempts} scored attempts. Report only recorded gameplay.`] } : run.knowledge,
      coverage,
      attempts,
      frames,
      eligibleEventIds,
    },
    eligibleEvents,
  };
}

export async function buildInvestigationInput(options: {
  run: RunRecord;
  includeFollowUp: boolean;
  loadFrame?: FrameLoader;
  cachedFrames?: ReadonlyMap<EvidenceId, ModelImage>;
  maxEventPairs?: number;
  maxSummaryTextLength?: number;
  signal?: AbortSignal;
}): Promise<InvestigationInput> {
  const {
    run,
    includeFollowUp,
    loadFrame,
    cachedFrames,
    maxEventPairs,
    maxSummaryTextLength,
    signal,
  } = options;

  if (includeFollowUp) {
    const { input } = await buildSynthesisInput({
      run,
      ...(loadFrame ? { loadFrame } : {}),
      ...(cachedFrames ? { cachedFrames } : {}),
      ...(maxEventPairs !== undefined ? { maxEventPairs } : {}),
      ...(maxSummaryTextLength !== undefined ? { maxSummaryTextLength } : {}),
      ...(signal ? { signal } : {}),
    });
    return input;
  }

  if (!run.knowledge) {
    throw new Error('Discovery knowledge is required before cloud investigation.');
  }

  const kinds: readonly AttemptKind[] = ['scored'];
  const coverage = getReportCoverage(run);
  const attempts = summarizeAttempts(run, kinds, maxSummaryTextLength);
  const frames = await selectInvestigationFrames({
    run,
    kinds,
    ...(loadFrame ? { loadFrame } : {}),
    ...(cachedFrames ? { cachedFrames } : {}),
    ...(maxEventPairs !== undefined ? { maxEventPairs } : {}),
    ...(signal ? { signal } : {}),
  });

  return {
    knowledge: run.knowledge,
    coverage,
    attempts,
    frames,
  };
}
