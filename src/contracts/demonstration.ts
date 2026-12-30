import { z } from 'zod';
import { gameActionSchema } from './validation.ts';
import type { GameAction, DiscoveryKnowledge, InferenceTrace } from './records.ts';
import type { ModelImage } from './ports.ts';

const unit = z.number().min(0).max(1);
export const demoInputSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('key'), key: z.string().refine(key => gameActionSchema.safeParse({ type: 'key', key }).success),
    down: z.boolean() }),
  z.strictObject({ type: z.literal('pointer'), x: unit, y: unit, phase: z.enum(['down', 'up', 'move']),
    button: z.enum(['left', 'middle', 'right']) }),
  z.strictObject({ type: z.literal('scroll'), x: unit, y: unit, deltaX: z.number().int().min(-1200).max(1200),
    deltaY: z.number().int().min(-1200).max(1200) }),
  z.strictObject({ type: z.literal('release') }),
]);
export type DemoInput = z.infer<typeof demoInputSchema>;
export interface DemoCapture {
  actions: GameAction[];
  examples: Array<{ action: GameAction; before: ModelImage; after: ModelImage }>;
}
export interface Demonstration {
  gameUrl: string;
  questions?: string[];
  rounds: number;
  actions: GameAction[];
  knowledge: DiscoveryKnowledge;
  inference: InferenceTrace;
}
export interface DemoRunner {
  openDemo(id: string, gameUrl: string, sound?: boolean): Promise<void>;
  demoFrame(id: string, sequence: number): Promise<{ sequence: number; jpeg: string } | null>;
  demoInput(id: string, input: DemoInput): Promise<void>;
  finishDemo(id: string): Promise<DemoCapture>;
  closeDemo(id: string): Promise<void>;
}

export function mergeKnowledge(first: DiscoveryKnowledge | undefined, next: DiscoveryKnowledge): DiscoveryKnowledge {
  if (!first) return next;
  const merge = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])];
  const confirmed = new Set(next.controls.flatMap(line => line.includes(' — ') ? [line.split(' — ')[0]] : []));
  const stillUncertain = first.limitations.filter(line => !line.includes(' — ') || !confirmed.has(line.split(' — ')[0]));
  return {
    ...(first.clarifications?.length || next.clarifications?.length
      ? { clarifications: merge(first.clarifications, next.clarifications) } : {}),
    ...(next.effects || first.effects ? { effects: next.effects ?? first.effects } : {}),
    ...(next.videoLessons || first.videoLessons ? { videoLessons: next.videoLessons ?? first.videoLessons } : {}),
    controls: merge(first.controls, next.controls), keys: merge(first.keys, next.keys),
    objectives: merge(first.objectives, next.objectives), triedPaths: merge(first.triedPaths, next.triedPaths),
    limitations: merge(stillUncertain, next.limitations),
  };
}

export function playerInstructions(notes?: string, knowledge?: DiscoveryKnowledge) {
  return [notes, ...(knowledge?.clarifications ?? [])].filter(Boolean).join('\n') || undefined;
}
