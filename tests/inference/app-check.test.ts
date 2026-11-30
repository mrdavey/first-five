import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deleteApp, getApps } from 'firebase/app';
import type { FirebaseApp } from 'firebase/app';
import {
  initializeAppCheck, ReCaptchaEnterpriseProvider, ReCaptchaV3Provider, setTokenAutoRefreshEnabled,
} from 'firebase/app-check';
import { DEMONSTRATION_EXAMPLE } from '../../src/contracts/examples.ts';
import { createBridgeClient } from '../../src/controller/bridge.ts';
import { createControllerService } from '../../src/controller/service.ts';
import { FIREBASE_APP_NAME } from '../../src/inference/index.ts';

const siteKey = 'placeholder-site-key';
const configSource = {
  VITE_FIREBASE_API_KEY: 'placeholder-key',
  VITE_FIREBASE_AUTH_DOMAIN: 'demo-first-five.firebaseapp.com',
  VITE_FIREBASE_PROJECT_ID: 'demo-first-five',
  VITE_FIREBASE_APP_ID: '1:123:web:abc',
  VITE_APP_CHECK_SITE_KEY: siteKey,
};
const stopAfterInitialization = new Error('Stop before gameplay begins.');
const bridge = createBridgeClient(async ({ method }: { method: string }) => {
  assert.equal(method, 'saveRun');
  throw stopAfterInitialization;
});

const providerCases = [
  { provider: 'recaptcha-enterprise', Provider: ReCaptchaEnterpriseProvider, debugFlag: undefined },
  { provider: undefined, Provider: ReCaptchaV3Provider, debugFlag: true },
  { provider: 'recaptcha-v3', Provider: ReCaptchaV3Provider, debugFlag: true },
] as const;

for (const { provider, Provider, debugFlag } of providerCases) {
  test(`controller initializes Firebase App Check with ${provider ?? 'classic v3 by default'}`, async (t) => {
    const scope = globalThis as { FIREBASE_APPCHECK_DEBUG_TOKEN?: string | boolean };
    const initialDebugFlag = scope.FIREBASE_APPCHECK_DEBUG_TOKEN;
    delete scope.FIREBASE_APPCHECK_DEBUG_TOKEN;
    t.after(async () => {
      if (initialDebugFlag === undefined) delete scope.FIREBASE_APPCHECK_DEBUG_TOKEN;
      else scope.FIREBASE_APPCHECK_DEBUG_TOKEN = initialDebugFlag;
      const app = getApps().find(({ name }) => name === FIREBASE_APP_NAME);
      if (app) await deleteApp(app);
    });

    // Keep the real SDK's App Check initialization and provider instance. Stub
    // only the provider's browser script bootstrap so this runs offline in Node.
    const prototype = Provider.prototype as unknown as { initialize(app: FirebaseApp): void };
    const initialize = t.mock.method(prototype, 'initialize', (_app: FirebaseApp) => {});
    const { service, error } = createControllerService(bridge, {
      configSource: { ...configSource, VITE_APP_CHECK_PROVIDER: provider },
    });
    assert.equal(error, null);
    assert.ok(service);
    const stopped = assert.rejects(service.start({ gameUrl: DEMONSTRATION_EXAMPLE.gameUrl }, {
      demonstration: DEMONSTRATION_EXAMPLE, signal: new AbortController().signal,
    }), (error) => error === stopAfterInitialization);

    assert.equal(initialize.mock.callCount(), 1);
    const call = initialize.mock.calls[0]!;
    assert.ok(call.this instanceof Provider);
    assert.equal(call.arguments[0].name, FIREBASE_APP_NAME);
    assert.equal(scope.FIREBASE_APPCHECK_DEBUG_TOKEN, debugFlag);
    // Firebase accepts reinitialization only when the provider, key and refresh
    // option match those used by the controller.
    const appCheck = initializeAppCheck(call.arguments[0], {
      provider: new Provider(siteKey),
      isTokenAutoRefreshEnabled: true,
    });
    setTokenAutoRefreshEnabled(appCheck, false);
    assert.equal(initialize.mock.callCount(), 1);
    await stopped;
  });
}

test('controller reports invalid App Check configuration before starting a playtest', () => {
  const invalid = createControllerService(bridge, {
    configSource: { ...configSource, VITE_APP_CHECK_PROVIDER: 'placeholder-invalid-value' },
  });
  assert.equal(invalid.service, null);
  assert.match(invalid.error ?? '', /FIRST_FIVE_APP_CHECK_PROVIDER.*recaptcha-enterprise/);

  const missingKey = createControllerService(bridge, {
    configSource: { ...configSource, VITE_APP_CHECK_PROVIDER: 'recaptcha-enterprise', VITE_APP_CHECK_SITE_KEY: '' },
  });
  assert.equal(missingKey.service, null);
  assert.match(missingKey.error ?? '', /FIRST_FIVE_APP_CHECK_SITE_KEY/);
});
