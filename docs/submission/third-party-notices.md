# Third-Party Notices and Attributions

First Five is released under the [Apache License, Version 2.0](../../LICENSE). This document attributes the open-source packages, runtime binaries, external verification games, and design references used in or alongside the project.

---

## 1. Direct Runtime Dependencies (`package.json`)

| Package | Pinned Version | License | Upstream / Copyright | Role in First Five |
| --- | --- | --- | --- | --- |
| [`firebase`](https://github.com/firebase/firebase-js-sdk) (`@firebase/app`, `@firebase/app-check`, `@firebase/ai`) | `12.19.0` (with `@firebase/app@0.16.2`, `@firebase/app-compat@0.5.18` overrides) | Apache-2.0 | Google LLC | Firebase AI Logic hybrid web SDK (`GoogleAIBackend`, `PREFER_ON_DEVICE`, `ONLY_ON_DEVICE`, `ONLY_IN_CLOUD`) and Firebase App Check (`ReCaptchaEnterpriseProvider`, `ReCaptchaV3Provider`). |
| [`playwright`](https://github.com/microsoft/playwright) (`playwright-core`) | `1.64.1` | Apache-2.0 | Microsoft Corporation | Launches installed desktop Google Chrome (`channel: 'chrome'`), isolates per-attempt browser contexts, dispatches bounded keyboard/mouse input, and records VP9 WebM screencasts. |
| [`tesseract.js`](https://github.com/naptha/tesseract.js) | `7.0.0` | Apache-2.0 | Tesseract.js contributors | Local recognition of captions drawn on game canvases. |
| [`@tesseract.js-data/eng`](https://github.com/naptha/tessdata) | `1.0.0` | MIT (npm package) | Tesseract.js data contributors | Bundled English recognition data. |
| [`pngjs`](https://github.com/pngjs/pngjs) | `7.0.0` | MIT | pngjs contributors | Prepare screenshot contrast for local text recognition. |
| [`react`](https://github.com/facebook/react) | `19.3.0` | MIT | Meta Platforms, Inc. and affiliates | Declarative UI components for the developer controller. |
| [`react-dom`](https://github.com/facebook/react) | `19.3.0` | MIT | Meta Platforms, Inc. and affiliates | Browser DOM rendering for the controller workspace and replay viewer. |
| [`zod`](https://github.com/colinhacks/zod) | `4.6.5` | MIT | Colin McDonnell | Runtime schema validation for `RunRecord`, model JSON replies, URLs, bounded game inputs, and `__firstFiveBridge` RPC envelopes. |

---

## 2. Direct Development & Build Dependencies (`package.json`)

| Package | Pinned Version | License | Upstream / Copyright | Role in First Five |
| --- | --- | --- | --- | --- |
| [`typescript`](https://github.com/microsoft/TypeScript) | `5.9.3` | Apache-2.0 | Microsoft Corporation | Static type checking (`tsc --noEmit`). |
| [`vite`](https://github.com/vitejs/vite) | `8.0.14` | MIT | VoidZero Inc. and Vite contributors | Bundling and local loopback preview server for the controller UI. |
| [`@vitejs/plugin-react`](https://github.com/vitejs/vite-plugin-react) | `6.1.2` | MIT | Vite contributors | React JSX transform and Vite integration. |
| [`@types/node`](https://github.com/DefinitelyTyped/DefinitelyTyped) | `24.13.6` | MIT | DefinitelyTyped contributors | TypeScript definitions for Node.js 24 built-ins (`node:sqlite`, `node:test`, `node:http`). |
| [`@types/pngjs`](https://github.com/DefinitelyTyped/DefinitelyTyped) | `6.0.5` | MIT | DefinitelyTyped contributors | PNG image types for the runner. |
| [`@types/react`](https://github.com/DefinitelyTyped/DefinitelyTyped) | `19.3.3` | MIT | DefinitelyTyped contributors | TypeScript definitions for React 19. |
| [`@types/react-dom`](https://github.com/DefinitelyTyped/DefinitelyTyped) | `19.3.0` | MIT | DefinitelyTyped contributors | TypeScript definitions for React DOM 19. |

---

## 3. Transitive Dependency & Tooling Licenses

Inspecting all packages in `package-lock.json` yields only permissive and file-level weak-copyleft open-source licenses compatible with Apache-2.0 distribution:

- **Apache-2.0** (60 packages, including `@firebase/*` and `playwright*`)
- **MIT** (67 packages, including `react`, `vite`, `zod`, `rollup`, and `@types/*`)
- **MPL-2.0** (12 packages: `lightningcss@1.33.0` and its platform-specific native prebuilds used unmodified by Vite's CSS pipeline; no MPL-covered source files are modified or committed in this repository)
- **BSD-2-Clause** (1 package)
- **BSD-3-Clause** (11 packages)
- **ISC** (6 packages)
- **0BSD** (1 package: `tslib`)

### Playwright Pinned FFmpeg

When `npx playwright install ffmpeg` is executed locally or in CI, Playwright downloads its lockfile-pinned FFmpeg build (`ffmpeg-1013`) outside the Git repository to encode WebM attempt videos. FFmpeg is licensed under the LGPL v2.1+ / GPL v2+ depending on build configuration and is invoked strictly as an external subprocess by Playwright, never bundled into or distributed from this repository.

---

## Game fixtures

The games under [tests/fixtures](../../tests/fixtures/README.md) were written for First Five. External games used for independent testing are distributed by their respective owners.
