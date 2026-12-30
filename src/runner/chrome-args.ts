/**
 * Playwright 1.64.1's default `--disable-features` entries from
 * `playwright-core/src/server/chromium/chromiumSwitches.ts`.
 *
 * Playwright's `ignoreDefaultArgs` filters whole switches by exact string match.
 * Re-enabling only `OptimizationHints` (required for Chrome to start
 * `OptimizationGuideKeyedService` and `ManifestBrokerState` for `LanguageModel`)
 * while preserving unrelated disabled features requires ignoring the combined
 * default switch and supplying the filtered list in `args`.
 */
export const PLAYWRIGHT_DEFAULT_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'DialMediaRouteProvider',
  'GlobalMediaControls',
  'HttpsUpgrades',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'ThirdPartyStoragePartitioning',
  'BlockOriginHeaderModificationOnRedirect',
  'AvoidCorsURLLoaderRestartOnRedirect',
  'Translate',
  'AutoDeElevate',
  'OptimizationHints',
  'NetworkTimeServiceQuerying',
  'AimEnabled',
  'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion',
] as const;

export const CHROME_MODEL_SERVICE_FEATURE = 'OptimizationHints';

export const RETAINED_CHROME_DISABLED_FEATURES: readonly string[] =
  PLAYWRIGHT_DEFAULT_DISABLED_FEATURES.filter((feature) => feature !== CHROME_MODEL_SERVICE_FEATURE);

export const PLAYWRIGHT_DISABLE_FEATURES_ARG =
  `--disable-features=${PLAYWRIGHT_DEFAULT_DISABLED_FEATURES.join(',')}`;

export const RETAINED_DISABLE_FEATURES_ARG =
  `--disable-features=${RETAINED_CHROME_DISABLED_FEATURES.join(',')}`;

export interface ChromeModelLaunchArgs {
  ignoreDefaultArgs: string[];
  args: string[];
}

export function chromeLaunchEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { FIRST_FIVE_DECISIONS_API_KEY: _privateKey, ...env } = source;
  return env;
}

/**
 * Smallest targeted delta from Playwright's Chromium defaults so installed
 * Chrome can start its on-device model service and fetch the model manifest
 * while keeping unrelated automation switches disabled.
 */
export function chromeModelLaunchArgs(): ChromeModelLaunchArgs {
  const defaultScreenshotFeature = 'CDPScreenshotNewSurface';
  const features = ['OptimizationGuideManifestBroker', 'AIApiFoundationalModel:model_version/v4'];
  if (!process.env.PLAYWRIGHT_LEGACY_SCREENSHOT) features.unshift(defaultScreenshotFeature);
  return {
    ignoreDefaultArgs: [
      '--disable-component-update',
      '--disable-background-networking',
      PLAYWRIGHT_DISABLE_FEATURES_ARG,
      `--enable-features=${defaultScreenshotFeature}`,
    ],
    // Chrome 158's chrome://flags/#gemma4-for-built-in-ai selects v4 for the Prompt API.
    args: [
      RETAINED_DISABLE_FEATURES_ARG,
      `--enable-features=${features.join(',')}`,
    ],
  };
}
