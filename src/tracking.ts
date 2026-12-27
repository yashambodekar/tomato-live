import type { RequestHandler } from "express";
import { EventEmitter } from "node:events";
import { db, redis, id, log } from "./core.js";
import { owned } from "./orders.js";
import type { Actor } from "./auth.js";
import { latest, eta } from "./geo.js";

export async function snapshot(actor: Actor, order_id: string) {
  const o = await owned(actor, order_id);
  const assigned = o.dispatch_status === "ASSIGNED" && o.rider_id;
  const fix = assigned ? await latest(assigned) : null;
  const pickup = await db.restaurants.findUniqueOrThrow({
    where: { id: o.restaurant_id },
  });
  return {
    order_id,
    status: o.status,
    payment_status: o.payment_status,
    dispatch_status: o.dispatch_status,
    rider_id: o.rider_id,
    rider_location: fix,
    eta_minutes: eta(o, pickup, fix),
    timestamp: new Date().toISOString(),
    status_at: o.status_at,
  };
}
const events = new EventEmitter().setMaxListeners(0);
let sub: ReturnType<typeof redis.duplicate> | undefined;
let ready: Promise<unknown> | undefined;
const clients = new Set<() => void>();
export function endStreams() {
  for (const end of clients) end();
  sub?.disconnect();
  sub = undefined;
  ready = undefined;
}
function listen() {
  if (!sub) {
    sub = redis.duplicate();
    sub.on("message", (_, channel) => events.emit(channel));
    sub.on("error", (err) => log.error({ err }, "subscription error"));
    ready = sub.subscribe("tracking").catch((e) => {
      endStreams();
      throw e;
    });
  }
  return ready;
}
export const track: RequestHandler = async (req, res) => {
  const order_id = id.parse(req.params.id);
  await owned(req.actor, order_id);
  await listen();
  if (res.destroyed) return;
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  res.write("retry: 2000\n\n");
  const key = "order:" + order_id;
  let riderKey = "",
    busy = false,
    dirty = false,
    ended = false,
    first = true;
  function end() {
    if (ended) return;
    ended = true;
    clearInterval(heartbeat);
    events.off(key, refresh);
    if (riderKey) events.off(riderKey, refresh);
    clients.delete(end);
    res.end();
  }
  async function refresh() {
    if (ended) return;
    if (Date.now() >= req.actor.exp * 1000) return end();
    if (busy) {
      dirty = true;
      return;
    }
    busy = true;
    try {
      const data = await snapshot(req.actor, order_id);
      if (ended) return;
      const next =
        data.rider_id && data.dispatch_status === "ASSIGNED"
          ? "rider:" + data.rider_id
          : "";
      if (next !== riderKey) {
        if (riderKey) events.off(riderKey, refresh);
        riderKey = next;
        if (next) {
          events.on(next, refresh);
          dirty = true;
        }
      }
      if (
        !res.write(
          `event: ${first ? "snapshot" : "update"}\ndata: ${JSON.stringify(data)}\n\n`,
        )
      )
        end();
      first = false;
    } catch (err) {
      log.warn({ err }, "closing stream");
      end();
    } finally {
      busy = false;
      if (dirty && !ended) {
        dirty = false;
        void refresh();
      }
    }
  }
  const heartbeat = setInterval(() => {
    res.write(": heartbeat\n\n");
    void refresh();
  }, 10000);
  clients.add(end);
  res.on("close", end);
  events.on(key, refresh);
  await refresh();
};
