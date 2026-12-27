// Supervise two independent Node processes on hosts with only one container.
import { execFileSync, spawn } from "node:child_process";

execFileSync(process.execPath, ["scripts/migrate.mjs"], { stdio: "inherit" });

let stopping = false;
const children = ["worker", "server"].map((name) => {
  const child = spawn(process.execPath, ["dist/src/" + name + ".js"], {
    stdio: "inherit",
  });
  child.on("error", (error) => {
    console.error(name, error.message);
    shutdown(1);
  });
  child.once("exit", (code, signal) => {
    if (!stopping) {
      console.error(name, "exited unexpectedly", code, signal);
      shutdown(1);
    }
  });
  return child;
});

function shutdown(exitCode) {
  if (stopping) return;
  stopping = true;
  process.exitCode = exitCode;
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
  }, 15000).unref();
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => shutdown(0));
}
