import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { ControllerApp } from './App.tsx';
import type { ControllerAppProps } from './App.tsx';
import { createMemoryRunStore, getDefaultBridgeClient } from './bridge.ts';
import { createControllerService } from './service.ts';
import type { FirstFiveControllerBootstrap } from './bridge.ts';

export function resolveControllerBootstrap(
  overrides?: FirstFiveControllerBootstrap,
  globalScope: unknown = globalThis,
): ControllerAppProps {
  const injected =
    overrides ??
    (globalScope && typeof globalScope === 'object'
      ? (globalScope as { __firstFiveController?: FirstFiveControllerBootstrap })
          .__firstFiveController
      : undefined);

  const bridge = getDefaultBridgeClient(globalScope);
  const store = injected?.store ?? bridge ?? createMemoryRunStore(injected?.initialRun ? [injected.initialRun] : []);
  const evidence = injected?.evidence ?? bridge ?? null;
  // An injected service owns its own wiring. Otherwise build the production service
  // from the trusted bridge; checks inject only `inference` to replace model responses.
  const resolved = injected?.service ? null : createControllerService(bridge, {
    inference: injected?.inference ?? null,
  });

  return {
    service: injected?.service ?? resolved?.service ?? null,
    store,
    evidence,
    initialRun: injected?.initialRun ?? null,
    serviceError: injected?.serviceError ?? resolved?.error ?? null,
  };
}

export function mountController(
  container: HTMLElement,
  overrides?: FirstFiveControllerBootstrap,
): Root {
  const props = resolveControllerBootstrap(overrides);
  const root = createRoot(container);
  root.render(
    <StrictMode>
      <ControllerApp {...props} />
    </StrictMode>,
  );
  return root;
}
