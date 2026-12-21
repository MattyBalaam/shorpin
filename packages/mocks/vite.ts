// For an app whose preview build bundles msw into its server, so the image
// needs only production dependencies (README "Preview behaviour").
import { readFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import type { Plugin } from "vite";

/**
 * msw's interceptors read a WebAssembly HTTP parser from beside their own
 * module, at `new URL("./llhttp/llhttp.wasm", import.meta.url)`, which the
 * bundler can't follow. Emits it next to whichever server chunk ended up
 * with that code.
 */
export function mswLlhttpWasm(): Plugin {
  const wasmPath = "./llhttp/llhttp.wasm";

  return {
    name: "shorpin:msw-llhttp-wasm",
    applyToEnvironment: (environment) => environment.name === "ssr",
    async generateBundle(_options, bundle) {
      const chunk = Object.values(bundle).find(
        (file) => file.type === "chunk" && file.code.includes(`"${wasmPath}"`),
      );
      if (!chunk) return;

      const mswEntry = await this.resolve("msw");
      const interceptors = mswEntry && (await this.resolve("@mswjs/interceptors", mswEntry.id));
      if (!interceptors) {
        this.error(`Can't resolve @mswjs/interceptors to copy ${wasmPath}`);
      }

      this.emitFile({
        type: "asset",
        fileName: posix.join(posix.dirname(chunk.fileName), wasmPath),
        source: await readFile(join(dirname(interceptors.id), wasmPath)),
      });
    },
  };
}
