import { parseModelOutput } from '../contracts/index.ts';
import type { DiscoveryKnowledge, InferenceAdapter, InferenceRequest, RunInput } from '../contracts/index.ts';
import { checkInferenceTrace } from './model.ts';

export interface ControlObservation { input: string; effect: string }

/** Keep the actual input fixed while the model checks whether its proposed effect is credible. */
export async function reviewControls(inference: InferenceAdapter, input: RunInput, observations: ControlObservation[],
  uncertainties: string[], prior?: DiscoveryKnowledge, signal?: AbortSignal) {
  const request: InferenceRequest = {
    purpose: 'review-controls', route: 'device-preferred', allowCloudFrames: Boolean(input.allowCloudFrames), allowCloudText: input.allowCloudText,
    input: { instructions: input.instructions, observations: observations.map(row => row.input ? row.input + ' — ' + row.effect : row.effect), uncertainties, prior },
  };
  const reply = await inference.generate(request, signal);
  checkInferenceTrace(request, reply);
  const review = parseModelOutput('review-controls', reply.output);
  const effects = new Map<number, string>();
  for (const { observation, supported, effect } of review.bindings) {
    const row = observations[observation];
    if (!row || !supported) continue;
    // Explicit negative observations cannot support a causal binding even if the reviewer accepts them.
    const unchanged = /\b(?:no (?:clear |visible |observable )?(?:effect|response|change)|(?:continued|unchanged)[^.]*as before|unaffected by (?:the )?(?:key|input|press))\b/i;
    if (!unchanged.test(row.effect)) effects.set(observation, effect);
  }
  const controls: string[] = [];
  const limitations = [...uncertainties];
  for (const [index, row] of observations.entries()) {
    const effect = effects.get(index);
    if (effect) controls.push(row.input ? row.input + ' — ' + effect : effect);
    else limitations.push((row.input || row.effect) + ' — gameplay effect unconfirmed.');
  }
  const uncertainInputs = [...new Set(limitations.flatMap(line => line.includes(' — ')
    ? [line.split(' — ')[0]!] : []))];
  const questions = uncertainInputs.length ? uncertainInputs.slice(0, 3).map(label => {
    const cue = label.replace(/^Key /, '').split(' (hold')[0]!.toLowerCase();
    return review.questions.find(question => question.toLowerCase().split(/[^\p{L}\p{N}]+/u).includes(cue)) ??
      'What should happen in the game when you use ' + label + '?';
  }) : review.questions;
  return { controls, limitations, objectives: review.objectives, questions, trace: reply.trace };
}
