import { redis, env, point, type Point } from "./core.js";
import type { RequestHandler } from "express";
import type { orders } from "@prisma/client";
export type Fix = Point & { timestamp: string };
const geo = "tomato:positions";
export const fixKey = (rider: string) => "fix:" + rider;
export async function ping(rider: string, p: Point) {
  const fix = { ...p, timestamp: new Date().toISOString() };
  const result = await redis
    .multi()
    .geoadd(geo, p.lng, p.lat, rider)
    .zadd("tomato:seen", Date.now(), rider)
    .set(fixKey(rider), JSON.stringify(fix), "EX", 60)
    .publish("tracking", "rider:" + rider)
    .exec();
  if (!result || result.some(([err]) => err))
    throw new Error("Location write failed");
  return fix;
}
export const location: RequestHandler = async (req, res) => {
  res.json(await ping(req.actor.sub, point.parse(req.body)));
};
export async function latest(rider: string): Promise<Fix | null> {
  const value = await redis.get(fixKey(rider));
  return value ? JSON.parse(value) : null;
}
export async function nearby(p: Point) {
  const ids = (await redis.geosearch(
    geo,
    "FROMLONLAT",
    p.lng,
    p.lat,
    "BYRADIUS",
    env.RADIUS_KM,
    "km",
    "ASC",
  )) as string[];
  if (!ids.length) return [];
  const fixes = await redis.mget(...ids.map(fixKey));
  return ids.filter((_, i) => fixes[i] !== null);
}
export function km(a: Point, b: Point) {
  const r = Math.PI / 180;
  const h =
    Math.sin(((a.lat - b.lat) * r) / 2) ** 2 +
    Math.cos(a.lat * r) *
      Math.cos(b.lat * r) *
      Math.sin(((a.lng - b.lng) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, h)));
}
export function eta(
  o: Point & Pick<orders, "status">,
  pickup: Point,
  fix: Fix | null,
) {
  if (o.status === "DELIVERED") return 0;
  if (!fix || o.status === "CANCELLED") return null;
  const distance =
    o.status === "PICKED_UP" ? km(fix, o) : km(fix, pickup) + km(pickup, o);
  return Math.max(
    1,
    Math.ceil((distance * env.ROAD_FACTOR * 60) / env.SPEED_KMH),
  );
}
