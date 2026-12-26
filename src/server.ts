import { app } from "./app.js";
import { env, close, log } from "./core.js";
import { endStreams } from "./tracking.js";
const server = app.listen(env.PORT, "0.0.0.0", () =>
  log.info({ port: env.PORT }, "API listening"),
);
server.requestTimeout = 30000;
server.headersTimeout = 15000;
for (const signal of ["SIGTERM", "SIGINT"])
  process.once(signal, () => {
    server.close(async () => {
      await close();
    });
    endStreams();
    setTimeout(() => server.closeAllConnections(), 12000).unref();
  });
