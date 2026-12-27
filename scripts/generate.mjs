import { execFileSync } from "node:child_process";
// Prisma 7 generates the JS client via WASM. Avoid the CLI's unrelated
// native migration engine download when generating on offline Linux hosts.
if (process.platform === "linux")
  process.env.PRISMA_SCHEMA_ENGINE_BINARY ??= "/usr/bin/false";
execFileSync(
  process.execPath,
  ["node_modules/prisma/build/index.js", "generate"],
  { stdio: "inherit" },
);
