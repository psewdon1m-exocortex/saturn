import { defineConfig } from "tsup";

export default defineConfig({
  entry: { main: "src/main.ts", "sync-lifecycle": "ops/sync-lifecycle.mts" },
  format: ["esm"],
  target: "node24",
  platform: "node",
  sourcemap: process.env.VAULT_RELEASE_BUILD !== "true",
  clean: true,
});
