import type { chromium } from 'playwright';
import { chromeLaunchEnv, chromeModelLaunchArgs } from '../../src/runner/chrome-args.ts';

type PersistentLaunchOptions = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

export interface ProbeLaunchConfig {
  headless?: boolean;
}

export function probeLaunchOptions({ headless = false }: ProbeLaunchConfig = {}): PersistentLaunchOptions {
  return {
    channel: 'chrome',
    env: chromeLaunchEnv(),
    headless,
    chromiumSandbox: true,
    viewport: { width: 960, height: 760 },
    ...chromeModelLaunchArgs(),
  };
}
