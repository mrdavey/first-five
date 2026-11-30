import type { AttemptSummary, FollowUpDraft, FollowUpRequest, RunRecord, ScenarioDraft } from '../contracts/index.ts';
import { getFollowUpRequests } from '../contracts/index.ts';

// Compare the action and the expected effect independently. Rewording the
// rationale or asking for another fresh session does not create a new test.
const promptWords = new Set(('a an the in on at from of to when with if or and is are its it whether ' +
  'check test verify confirm determine observe see investigate try retry repeat again once another fresh session game ' +
  'use using press click tap button key control player visible then will does can still').split(' '));

function terms(text: string) {
  const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.filter(word => !promptWords.has(word));
}

function sameText(a: string, b: string) {
  if (a.trim().toLowerCase() === b.trim().toLowerCase()) return true;
  const left = terms(a), right = terms(b);
  if (!left.length || left.length !== right.length) return false;
  // Input order matters when a test specifies a sequence.
  if (!/\b(?:before|after|then|followed|first|second)\b/i.test(a + ' ' + b)) {
    left.sort();
    right.sort();
  }
  return left.every((term, i) => term === right[i]);
}

export function repeatsFollowUp(proposed: ScenarioDraft, previous: readonly ScenarioDraft[]) {
  return previous.some(prior => sameText(proposed.description, prior.description) &&
    sameText(proposed.observableOutcome, prior.observableOutcome));
}

function alreadyInvestigated(prior: FollowUpRequest, basis: AttemptSummary, draft: FollowUpDraft) {
  if ((prior.basisAttemptId ?? prior.scenario.revisitOf) !== basis.attemptId) return false;
  return !draft.basisEventId || !prior.basisEventId || prior.basisEventId === draft.basisEventId;
}

/** Return a durable stop reason when an extra browser session has no supported new question. */
export function reviewFollowUp(run: RunRecord, draft: FollowUpDraft, attempts: readonly AttemptSummary[]) {
  const previous = getFollowUpRequests(run);
  const basis = attempts.find(a => a.attemptId === draft.basisAttemptId);
  // Existing checkpoint planners could return only a rationale for their single follow-up.
  const requiresBasis = run.limits.maxFollowUps !== undefined || previous.length > 0;
  if ((requiresBasis || draft.basisAttemptId || draft.basisEventId) && !basis) {
    return 'The proposed follow-up did not cite a recorded attempt.';
  }
  if (draft.basisEventId && !basis?.events.some(e => e.id === draft.basisEventId)) {
    return 'The proposed follow-up cited an action outside its supporting attempt.';
  }
  if (basis && previous.some(r => alreadyInvestigated(r, basis, draft))) {
    return 'A follow-up already investigated the cited observation.';
  }
  if (repeatsFollowUp(draft, previous.map(r => r.scenario))) {
    return 'The proposed follow-up repeated a question already tested.';
  }
}
