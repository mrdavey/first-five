import { createFakeInference, readFakeConfig } from './fake-inference.ts';

// The browser checks replace only the two model responses. Everything below the
// InferenceAdapter port (bridge, storage, recording, controller) is production code.
const fake = createFakeInference(readFakeConfig(location.search));
Object.assign(window, {
  __firstFiveController: { inference: fake.inference },
  __fakeInferenceState: fake.state,
});
void import('../../src/controller/main.tsx');
