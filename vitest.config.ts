import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config";

/**
 * Node 25+ installe son propre `localStorage` global (indéfini sans --localstorage-file), qui masque celui de jsdom.
 * On le désactive dans les processus de test, seulement si ce Node connaît l'option (les versions plus anciennes la refusent).
 */
const execArgv = process.allowedNodeEnvironmentFlags.has("--webstorage") ? ["--no-webstorage"] : [];

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: "jsdom",
      include: ["tests/unit/**/*.test.{ts,tsx}"],
      setupFiles: ["tests/unit/setup.ts"],
      coverage: { include: ["src/domain/**"] },
      pool: "forks",
      poolOptions: { forks: { execArgv } },
    },
  }),
);
