import { defineConfig } from "vite";
import { mswLlhttpWasm } from "@shorpin/mocks/vite";

// Preview builds only (build:preview): bundles the shared mock backend and
// msw into dist/preview-mocks.js, so a deployed image runs it with
// production dependencies only (see server/mocks.ts, README "Preview
// behaviour"). The workspace packages are TypeScript Node won't strip under
// node_modules; msw and @msw/data are dev dependencies.
export default defineConfig({
  publicDir: false,
  build: {
    outDir: "dist",
    emptyOutDir: false,
    ssr: "server/preview-mocks.ts",
    target: "node24",
    rollupOptions: { output: { entryFileNames: "preview-mocks.js" } },
  },
  ssr: { noExternal: [/^@shorpin\//, "msw", "@msw/data"] },
  plugins: [mswLlhttpWasm()],
});
