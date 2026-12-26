import { docs } from "./openapi.js";
import { metrics, limit } from "./ops.js";
import { ask } from "./support.js";
import { track } from "./tracking.js";
import { accept, inbox } from "./dispatch.js";
import express from "express";
import { auth, provision, ownRider } from "./auth.js";
import { errors, Fault, id, redis, db } from "./core.js";
import { createOrder, changeStatus, owned } from "./orders.js";
import { webhook } from "./payments.js";
import { location } from "./geo.js";

export const app = express();
app.disable("x-powered-by");
docs(app);
app.get("/health", (_, res) => {
  res.json({ ok: true });
});
app.get("/ready", async (_, res) => {
  try {
    await Promise.all([db.$queryRaw`SELECT 1`, redis.ping()]);
    res.json({ ready: true });
  } catch {
    throw new Fault(503, "UNAVAILABLE");
  }
});
app.post(
  "/api/payments/webhook",
  express.raw({ type: "application/json", limit: "64kb", inflate: false }),
  webhook,
);
app.use(express.json({ limit: "128kb" }));
app.post("/api/eval/actors", limit("provision", 120), provision);
app.post(
  "/api/orders",
  auth("customer"),
  limit("createOrder", 1200),
  createOrder,
);
app.post(
  "/api/orders/:id/status",
  auth(),
  limit("changeStatus", 3600),
  changeStatus,
);
app.get("/api/orders/:id", auth(), async (req, res) => {
  res.json(await owned(req.actor, id.parse(req.params.id)));
});
app.post(
  "/api/riders/:id/location",
  auth("rider"),
  ownRider,
  limit("location", 90),
  location,
);
app.get(
  "/api/riders/:id/offers",
  auth("rider"),
  ownRider,
  limit("inbox", 1200),
  inbox,
);
app.post(
  "/api/riders/:id/offers/:offerId/accept",
  auth("rider"),
  ownRider,
  limit("accept", 600),
  accept,
);
app.get(
  "/api/orders/:id/track",
  auth("customer", "admin"),
  limit("track", 120),
  track,
);
app.post("/api/support/ask", auth("customer", "admin"), limit("ask", 60), ask);
app.post("/api/ops/surge", auth("admin"), metrics);
app.use(() => {
  throw new Fault(404, "NOT_FOUND");
});
app.use(errors);
