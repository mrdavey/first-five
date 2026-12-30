import { z } from 'zod';
import type { RunInput } from './records.ts';
import { jsonDigest } from './portable-json.ts';

export const ENGINE_VERSION = '0.1.0';
export const PORTABLE_VERSIONS = { TestSpec: 1, RunRequest: 1, EvidenceBundle: 1, Progress: 1, Capabilities: 1 } as const;
export const portableId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/);
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const unsafe = /[\u0000-\u001f]|(?:[a-z]+:\/\/|javascript:|data:|<\/?\w|\$\(|```|\b(?:exec|eval|fetch|querySelector)\s*\(|\b(?:curl|wget|sudo|bash|powershell|bearer)\s|\b(?:token|password|api[_ -]?key|secret)\s*[:=]|\S+@\S+\.\S+|(?:^|\s)(?:\/|[a-z]:\\))/i;
const prose = z.string().min(1).max(500).refine(text => text === text.trim() && !unsafe.test(text),
  'Use plain text without URLs, commands, secrets or personal data.');
export const portableGameKey = z.string().regex(/^(?:[a-zA-Z0-9.,;'/`=\[\]\\-]|Arrow(?:Up|Down|Left|Right)|Space|Enter|Escape|Tab|Backspace|Delete|Shift|Home|End|PageUp|PageDown)$/);
const milestone = z.strictObject({
  id: portableId, condition: prose, evidence: z.enum(['observation', 'input-effect']),
  after: portableId.optional(), visibleText: prose.optional(), beforeText: prose.optional(), failureText: prose.optional(),
  key: portableGameKey.optional(),
}).refine(m => m.evidence === 'input-effect' || (!m.key && !m.beforeText && !m.failureText), 'Only an input effect can specify a key, before text or failure text.');
const hint = z.strictObject({
  conditionId: portableId.refine(value => value !== 'unaided'), text: prose,
  onMilestone: portableId.optional(), afterMs: z.int().min(0).max(600_000).optional(),
}).refine(h => !!h.onMilestone || h.afterMs !== undefined, 'Give a cue or elapsed time for the hint.');
export const testSpecSchema = z.strictObject({
  schema: z.literal('TestSpec'), version: z.literal(1), testId: portableId, revision: z.int().positive(),
  question: prose, milestones: z.array(milestone).min(1).max(32), hint: hint.optional(),
  playerBrief: prose.optional(), startGate: prose.optional(),
}).superRefine(({ milestones, hint }, ctx) => {
  const byId = new Map(milestones.map(m => [m.id, m]));
  milestones.forEach(({ id, after }, index) => {
    const issue = (key: string, message: string) => ctx.addIssue({ code: 'custom', path: ['milestones', index, key], message });
    if (byId.get(id) !== milestones[index]) issue('id', 'Duplicate milestone ID.');
    const seen = new Set([id]);
    while (after) {
      if (seen.has(after)) return issue('after', 'Cyclic milestone reference.');
      const parent = byId.get(after);
      if (!parent) return issue('after', 'Unknown milestone.');
      seen.add(after);
      after = parent.after;
    }
  });
  if (hint?.onMilestone && !byId.has(hint.onMilestone)) ctx.addIssue({
    code: 'custom', path: ['hint', 'onMilestone'], message: 'Unknown hint milestone.',
  });
});
export type TestSpec = z.infer<typeof testSpecSchema>;
export const viewportSchema = z.strictObject({ width: z.int().min(320).max(1920), height: z.int().min(240).max(1080) });
export const portableBounds = {
  scoredAttempts: 1000, maxFollowUps: 0, maxAttemptMs: 600_000, maxStartupMs: 120_000,
  maxDecisionsPerAttempt: 600, maxInputsPerAttempt: 1200, concurrency: 20,
} as const;
export const portableDefaults = {
  scoredAttempts: 5, maxFollowUps: 0, maxAttemptMs: 300_000, maxStartupMs: 30_000,
  maxDecisionsPerAttempt: 600, maxInputsPerAttempt: 1200, concurrency: 'auto',
} as const;
const limit = (name: keyof typeof portableBounds) => z.int().positive().max(portableBounds[name]);
const limits = z.strictObject({
  scoredAttempts: limit('scoredAttempts'), maxFollowUps: z.literal(0), maxAttemptMs: limit('maxAttemptMs'),
  maxStartupMs: limit('maxStartupMs').optional(), maxDecisionsPerAttempt: limit('maxDecisionsPerAttempt'),
  maxInputsPerAttempt: limit('maxInputsPerAttempt'), concurrency: z.union([limit('concurrency'), z.literal('auto')]).optional(),
});
const routes = z.enum(['device-only', 'device-preferred', 'adapter']);
const modes = z.enum(['independent', 'directed']);
const inputs = z.enum(['key', 'click', 'scroll', 'wait', 'move', 'drag']);
const gameUrl = z.string().max(4096).refine(value => {
  const url = URL.parse(value);
  return /^https?:\/\/[^/\s?#\\][^\s\\]*$/i.test(value) && !!url && !url.username && !url.password;
}, 'Supply an HTTP(S) game URL without credentials.');
export const requestFields = z.strictObject({
  schema: z.literal('RunRequest'), version: z.literal(1), requestId: portableId, testDigest: sha256Schema,
  mode: modes, conditionId: portableId, alternate: z.boolean().optional(), gameUrl,
  sharedProgress: z.boolean().optional(), build: z.strictObject({ id: portableId, source: z.literal('declared') }),
  viewport: viewportSchema, player: z.strictObject({ style: z.enum(['novice', 'practiced', 'explorer']), route: routes }),
  permissions: z.strictObject({ cloudFrames: z.boolean(), cloudText: z.boolean() }),
  limits, seed: portableId.optional(), requiredInputs: z.array(inputs).max(inputs.options.length).optional(),
  decisionIntervalMs: z.union([z.literal(500), z.literal(1000)]).optional(),
});
export const runRequestSchema = requestFields.superRefine((r, ctx) => {
  const issue = (path: string[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  if (r.alternate && (r.conditionId !== 'unaided' || r.limits.scoredAttempts > 500)) {
    issue(['alternate'], 'Alternate from unaided with up to 500 attempts per condition.');
  }
  if (r.player.route === 'device-only' && r.permissions.cloudFrames) issue(['player', 'route'], 'Device-only play requires private frames.');
  if (r.decisionIntervalMs && (!r.permissions.cloudFrames || !r.permissions.cloudText || r.player.route !== 'device-preferred')) {
    issue(['decisionIntervalMs'], 'Decision 2 requires device-preferred play and permission for cloud frames.');
  }
});
export type RunRequest = z.infer<typeof runRequestSchema>;
export const portableAssignmentSchema = z.strictObject({
  test: testSpecSchema, request: runRequestSchema, engineVersion: z.string().regex(/^[0-9a-zA-Z.+-]{1,80}$/),
}).superRefine(({ test, request }, ctx) => {
  const issue = (key: string, message: string) => ctx.addIssue({ code: 'custom', path: ['request', key], message });
  if (request.conditionId !== 'unaided' && request.conditionId !== test.hint?.conditionId) {
    issue('conditionId', 'Choose unaided or the assigned hint condition.');
  }
  if (request.alternate && !test.hint) issue('alternate', 'Alternation requires a hint.');
  if (request.mode === 'independent' && test.playerBrief) issue('mode', 'Only directed play accepts a player brief.');
  if (request.mode === 'directed' && !test.playerBrief) issue('mode', 'Directed play requires a player brief.');
  if ((request.alternate || request.conditionId !== 'unaided') && (test.hint?.afterMs ?? 0) >= request.limits.maxAttemptMs) {
    issue('limits', 'The hint must be eligible before the deadline.');
  }
});
export type PortableAssignment = z.infer<typeof portableAssignmentSchema>;

export const testDigest = (test: TestSpec) => jsonDigest(testSpecSchema.parse(test));
export async function verifyAssignment(value: unknown) {
  const assignment = portableAssignmentSchema.parse(value);
  if (assignment.request.testDigest !== await testDigest(assignment.test)) throw Error('request.testDigest does not match the approved test.');
  return assignment;
}
export function portableRunInput(portable: PortableAssignment): RunInput {
  const { request: r } = portable;
  return {
    portable, gameUrl: new URL(r.gameUrl).href, mode: r.mode,
    allowCloudFrames: r.permissions.cloudFrames, allowCloudText: r.permissions.cloudText,
    ...(r.decisionIntervalMs ? { decisionIntervalMs: r.decisionIntervalMs } : {}),
    limits: { ...portableDefaults, ...r.limits, scoredAttempts: r.limits.scoredAttempts * (r.alternate ? 2 : 1) },
  };
}
export async function resolveRunInput(test: TestSpec, request: RunRequest) {
  return portableRunInput(await verifyAssignment({ test, request, engineVersion: ENGINE_VERSION }));
}

export const capabilitiesSchema = z.strictObject({
  schema: z.literal('Capabilities'), version: z.literal(1), engineVersion: z.string().min(1),
  versions: z.strictObject({ TestSpec: z.literal(1), RunRequest: z.literal(1), EvidenceBundle: z.literal(1),
    Progress: z.literal(1), Capabilities: z.literal(1) }),
  modes: z.array(modes), inputs: z.array(inputs), formats: z.array(z.enum(['image/png', 'image/jpeg', 'video/webm', 'video/mp4'])),
  configuredRoutes: z.array(routes), decisionsConfigured: z.boolean(), deviceReadiness: z.literal('unchecked'),
  maximum: z.strictObject({ scoredAttempts: limit('scoredAttempts'), maxFollowUps: z.literal(0), maxAttemptMs: limit('maxAttemptMs'),
    maxStartupMs: limit('maxStartupMs'), maxDecisionsPerAttempt: limit('maxDecisionsPerAttempt'),
    maxInputsPerAttempt: limit('maxInputsPerAttempt'), concurrency: limit('concurrency') }),
  features: z.strictObject({ hints: z.boolean(), alternating: z.boolean(), privateText: z.boolean() }),
});
export type Capabilities = z.infer<typeof capabilitiesSchema>;
export function capabilities(configuredRoutes: Capabilities['configuredRoutes'] = [], decisionsConfigured = false): Capabilities {
  return capabilitiesSchema.parse({
    schema: 'Capabilities', version: 1, engineVersion: ENGINE_VERSION, versions: PORTABLE_VERSIONS,
    modes: modes.options, inputs: inputs.options, formats: ['image/png', 'image/jpeg', 'video/webm', 'video/mp4'],
    configuredRoutes, decisionsConfigured, deviceReadiness: 'unchecked', maximum: portableBounds,
    features: { hints: true, alternating: true, privateText: true },
  });
}
export function negotiate(request: RunRequest, available: Capabilities) {
  runRequestSchema.parse(request);
  const { configuredRoutes, modes, inputs, decisionsConfigured, maximum, features } = capabilitiesSchema.parse(available);
  const requireChoice = (path: string, value: string, choices: string[]) => {
    if (!choices.includes(value)) throw Error(path + ' unsupported. Available choices: ' + (choices.join(', ') || 'none configured'));
  };
  requireChoice('player.route', request.player.route, configuredRoutes);
  requireChoice('mode', request.mode, modes);
  request.requiredInputs?.forEach((input, i) => requireChoice('requiredInputs.' + i, input, inputs));
  if (request.decisionIntervalMs && !decisionsConfigured) throw Error('decisionIntervalMs requires configured Decisions.');
  if (request.alternate && !features.alternating) throw Error('alternate is unsupported.');
  if ((request.alternate || request.conditionId !== 'unaided') && !features.hints) throw Error('conditionId must be unaided.');
  if (!request.permissions.cloudText && !features.privateText) throw Error('permissions.cloudText cannot be disabled on this route.');
  const resolved = { ...portableDefaults, ...request.limits };
  resolved.scoredAttempts *= request.alternate ? 2 : 1;
  for (const key of Object.keys(maximum) as (keyof typeof maximum)[]) {
    const value = resolved[key];
    if (typeof value === 'number' && value > maximum[key]) throw Error('limits.' + key + ' exceeds maximum ' + maximum[key]);
  }
}
