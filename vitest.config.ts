import { defineConfig } from "vitest/config";

// Plain vitest, NOT @cloudflare/vitest-pool-workers.
//
// The workers pool resolves modules through `file:` URLs, and this repo lives under
// a directory containing "&" (AI Agents & Workflows) which breaks that URL parsing.
// The same bug is why the toolkit was relocated to ~/Documents/MCP-Toolkit.
//
// Everything worth testing here is reachable without the Workers runtime: the
// sanitizers and helpers are pure, and tool handlers are driven through
// `defineTools().dispatch()` with a stubbed Env and a mocked xero.js module.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // The toolkit ships raw TypeScript (`main: src/index.ts`), so it must be
    // transformed rather than treated as a prebuilt CJS/ESM dependency.
    server: {
      deps: {
        inline: ["@bashco/mcp-toolkit"],
      },
    },
  },
});
