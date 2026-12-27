import type { RequestHandler } from "express";
import { db, env, point, redis, Fault, type Tx, type Point } from "./core.js";
import { km, nearby } from "./geo.js";

export function compatible(p1: Point, d1: Point, p2: Point, d2: Point) {
  const pickup = km(p1, p2),
    drop = km(d1, d2);
  if (pickup > 0.75 || drop > 1.5) return false;
  const route = pickup + Math.min(km(p2, d1), km(p2, d2)) + drop;
  const detour = route - Math.max(km(p1, d1), km(p2, d2));
  return (detour * env.ROAD_FACTOR * 60) / env.SPEED_KMH <= 6;
}
export async function canBatch(tx: Tx, rider: string, p: Point, d: Point) {
  const routes = await tx.$queryRaw<
    (Point & { plat: number; plng: number; status: string })[]
  >`
 SELECT o.lat,o.lng,r.lat AS plat,r.lng AS plng,o.status FROM orders o
 JOIN restaurants r ON r.id=o.restaurant_id
 WHERE o.id IN (SELECT order_id FROM order_assignments WHERE rider_id=${rider} AND released_at IS NULL
 UNION ALL SELECT order_id FROM dispatch_offers WHERE rider_id=${rider} AND status='PENDING')`;
  return routes.every(
    (route) =>
      route.status === "READY" &&
      compatible({ lat: route.plat, lng: route.plng }, route, p, d),
  );
}
export async function pressure(tx: Tx, p: Point, ids: string[]) {
  const [supply] = await tx.$queryRaw<{ slots: number }[]>`
 SELECT coalesce(sum(capacity-active-reserved),0)::int AS slots FROM riders WHERE id=ANY(${ids}::text[])`;
  const pending = await tx.$queryRaw<
    Point[]
  >`SELECT r.lat,r.lng FROM orders o JOIN restaurants r ON r.id=o.restaurant_id WHERE o.dispatch_status='SEARCHING'`;
  const demand = pending.filter((q) => km(p, q) <= env.RADIUS_KM).length;
  const slots = supply.slots;
  return {
    demand,
    slots,
    ratio: slots ? demand / slots : null,
    surge: demand > slots,
    radius_km: env.RADIUS_KM,
  };
}
export const metrics: RequestHandler = async (req, res) => {
  const p = point.parse(req.body);
  res.json(await pressure(db, p, await nearby(p)));
};
export function limit(name: string, max: number): RequestHandler {
  return async (req, res, next) => {
    const key = "limit:" + name + ":" + (req.actor?.sub ?? req.ip);
    const count = (await redis.eval(
      "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n",
      1,
      key,
    )) as number;
    if (count > max) {
      res.set("Retry-After", "60");
      throw new Fault(429, "RATE_LIMITED");
    }
    next();
  };
}
