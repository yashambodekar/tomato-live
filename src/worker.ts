import { startWorker } from "./queue.js";
import { log, close } from "./core.js";
const stop = startWorker();
log.info("Dispatch worker started");
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, async () => {
    await stop();
    await close();
  });
