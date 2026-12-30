import { canonicalJson } from './portable-json.ts';
import { summarizeEvidence, type EvidenceBundle, type EvidenceMedia } from './portable-evidence.ts';
import { portableDefaults } from './portable.ts';

export function clipOffsetMs(file: EvidenceMedia, event: { id: string; videoOffsetMs: number }) {
  if (file.startMs === undefined || file.endMs === undefined || !file.eventIds.some(id => id === event.id) ||
      event.videoOffsetMs < file.startMs || event.videoOffsetMs >= file.endMs) return null;
  return event.videoOffsetMs - file.startMs;
}

/** Compare one controlled difference. Never infer a fix from a declared label. */
export function compareEvidence(left: EvidenceBundle, right: EvidenceBundle) {
  const issues = new Set<string>();
  const policy = ({ request: r, attempts, engineVersion, phase }: EvidenceBundle) => {
    const builds = new Set(attempts.flatMap(a => {
      const observed = a.observations.flatMap(o => o.gameVersion ? [o.gameVersion] : []);
      return observed.length ? observed : [undefined];
    }));
    if (!attempts.length || builds.has(undefined)) issues.add('missing observed build');
    if (builds.size > 1) issues.add('mixed builds');
    if (!r.seed) issues.add('uncontrolled seed');
    if (r.sharedProgress) issues.add('shared progress');
    if (phase !== 'completed' || attempts.some(a => !a.stopReason) ||
        attempts.length !== r.limits.scoredAttempts * (r.alternate ? 2 : 1)) issues.add('unfinished run');
    if (attempts.some(a => ['cancelled', 'model-error', 'browser-error', 'startup-limit'].includes(a.stopReason ?? ''))) {
      issues.add('tester stops');
    }
    if (r.alternate) issues.add('multiple conditions');
    const providers = attempts.flatMap(a => a.events.filter(e => e.source !== 'rule'));
    if (!providers.length || providers.some(e => !e.model)) issues.add('missing model version');
    return {
      engineVersion, testDigest: r.testDigest, mode: r.mode, player: r.player,
      providers: [...new Set(providers.map(e => e.source + '/' + e.model))].sort(),
      limits: { ...portableDefaults, ...r.limits }, viewport: r.viewport, seed: r.seed ?? null,
      permissions: r.permissions, interval: r.decisionIntervalMs ?? null, condition: r.conditionId,
      declared: r.build.id, observed: [...builds].sort().map(b => b ?? null),
    };
  };
  const a = policy(left), b = policy(right);
  const differences = (Object.keys(a) as (keyof typeof a)[]).filter(k => canonicalJson(a[k]) !== canonicalJson(b[k]));
  for (const key of differences) if (!['condition', 'observed', 'declared'].includes(key)) issues.add('changed ' + key);
  const observed = differences.includes('observed');
  const hint = differences.includes('condition');
  if (hint && (observed || differences.includes('declared'))) issues.add('changed build and condition');
  if (!hint && !observed) issues.add('no observed build change');
  return {
    comparison: issues.size ? 'descriptive' : hint ? 'hint' : 'build', differences, issues: [...issues],
    left: { settings: a, results: summarizeEvidence(left) }, right: { settings: b, results: summarizeEvidence(right) },
  };
}
