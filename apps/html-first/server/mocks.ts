// The shared mock backend (@shorpin/mocks) and msw, for preview mode only.
// The mock is TypeScript, and a deployed image would have it under
// node_modules, where Node won't strip types; msw is a dev dependency, which
// the image doesn't install. So build:preview bundles preview-mocks.ts, msw
// included, into dist/preview-mocks.js (vite.preview.config.ts); run from
// source, without that bundle, it loads directly.
import { existsSync } from "node:fs";

type Mocks = typeof import("./preview-mocks.ts");

const bundle = new URL("../dist/preview-mocks.js", import.meta.url);

export const mocks: Mocks = await import(existsSync(bundle) ? bundle.href : "./preview-mocks.ts");
