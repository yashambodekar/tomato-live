import { canBatch, pressure } from "./ops.js";
import { db, ensure, id, type Tx } from "./core.js";
import { nearby, latest } from "./geo.js";
import { locked, enqueue, releasePending } from "./orders.js";
import type { RequestHandler } from "express";
import type { riders } from "@prisma/client";

async function lockRider(tx: Tx, rider: string) {
  const [r] = await tx.$queryRaw<
    riders[]
  >`SELECT * FROM riders WHERE id=${rider} FOR UPDATE`;
  return r;
}
export async function search(order_id: string, attempt = 0, jobId?: string) {
  return db.$transaction(async (tx) => {
    const o = await locked(tx, order_id);
    if (o.status !== "READY" || o.dispatch_status !== "SEARCHING" || o.rider_id)
      return;
    if (jobId && o.search_job !== jobId)
      return;
    const pickup = await tx.restaurants.findUniqueOrThrow({
      where: { id: o.restaurant_id },
    });
    const ids = await nearby(pickup);
    if (ids.length) {
      // Prefer untried riders in distance order, then rotate by oldest timeout.
      const eligible = await tx.$queryRaw<{ id: string }[]>`
 SELECT r.id FROM riders r
 LEFT JOIN (SELECT rider_id,max(expires_at) AS last_try FROM dispatch_offers
 WHERE order_id=${order_id} AND status='EXPIRED' GROUP BY rider_id) h ON h.rider_id=r.id
 WHERE r.id=ANY(${ids}::text[]) AND active+reserved<capacity
 AND (last_try IS NULL OR last_try<=clock_timestamp()-interval '5 seconds')
 ORDER BY last_try NULLS FIRST,array_position(${ids}::text[],r.id)`;
      for (const { id: rider_id } of eligible) {
        const [rider] = await tx.$queryRaw<
          riders[]
        >`SELECT * FROM riders WHERE id=${rider_id} FOR UPDATE SKIP LOCKED`;
        if (!rider) continue;
        if (
          rider.active + rider.reserved >= rider.capacity ||
          !(await latest(rider_id))
        )
          continue;
        if (
          rider.active + rider.reserved > 0 &&
          !(await canBatch(tx, rider_id, pickup, o))
        )
          continue;
        await tx.riders.update({
          where: { id: rider_id },
          data: { reserved: { increment: 1 } },
        });
        const offer = await tx.dispatch_offers.create({
          data: { order_id, rider_id },
        });
        await tx.orders.update({
          where: { id: order_id },
          data: { dispatch_status: "OFFERED", updated_at: new Date() },
        });
        await enqueue(tx, order_id, "expire", 0, offer.expires_at, offer.id);
        await enqueue(tx, order_id, "notify");
        return offer;
      }
    }
    const { surge } = await pressure(tx, pickup, ids);
    await enqueue(
      tx,
      order_id,
      "search",
      attempt + 1,
      new Date(
        Date.now() +
          Math.min(surge ? 2000 : 5000, 250 * 2 ** Math.min(5, attempt)),
      ),
    );
  });
}
export async function expire(order_id: string, offer_id: string) {
  await db.$transaction(async (tx) => {
    const o = await locked(tx, order_id);
    if (o.dispatch_status !== "OFFERED") return;
    const offer = await tx.dispatch_offers.findFirst({
      where: { id: offer_id, order_id, status: "PENDING" },
    });
    if (!offer) return;
    const [clock] = await tx.$queryRaw<
      { due: boolean }[]
    >`SELECT expires_at<=clock_timestamp() AS due FROM dispatch_offers WHERE id=${offer_id}`;
    if (!clock.due) {
      await enqueue(tx, order_id, "expire", 0, offer.expires_at, offer_id);
      return;
    }
    await releasePending(tx, offer, "EXPIRED");
    await tx.orders.update({
      where: { id: order_id },
      data: { dispatch_status: "SEARCHING", updated_at: new Date() },
    });
    await enqueue(tx, order_id, "search");
    await enqueue(tx, order_id, "notify");
  });
}
export const inbox: RequestHandler = async (req, res) => {
  const offers =
    await db.$queryRaw`SELECT id AS offer_id,order_id FROM dispatch_offers WHERE rider_id=${req.actor.sub} AND status='PENDING' AND expires_at>clock_timestamp() ORDER BY expires_at`;
  res.json({ offers });
};
export const accept: RequestHandler = async (req, res) => {
  const offer_id = id.parse(req.params.offerId);
  const rider_id = req.actor.sub;
  const offer = await db.dispatch_offers.findUnique({
    where: { id: offer_id },
  });
  ensure(offer, 404, "OFFER_NOT_FOUND");
  ensure(offer.rider_id === rider_id, 403, "NOT_YOUR_OFFER");
  const { order_id } = offer;
  const order = await db.$transaction(async (tx) => {
    const o = await locked(tx, order_id);
    ensure(
      o.status === "READY" && o.dispatch_status === "OFFERED" && !o.rider_id,
      409,
      "OFFER_CLOSED",
    );
    await lockRider(tx, rider_id);
    // Compare the database clock after waiting on both locks, not transaction start.
    const changed =
      await tx.$executeRaw`UPDATE dispatch_offers SET status='ACCEPTED'
 WHERE id=${offer_id} AND rider_id=${rider_id} AND status='PENDING' AND expires_at>clock_timestamp()`;
    ensure(changed === 1, 409, "OFFER_CLOSED");
    ensure(await latest(rider_id), 409, "RIDER_OFFLINE");
    await tx.riders.update({
      where: { id: rider_id },
      data: { active: { increment: 1 }, reserved: { decrement: 1 } },
    });
    await tx.order_assignments.create({
      data: { order_id, rider_id, offer_id },
    });
    await enqueue(tx, order_id, "notify");
    return tx.orders.update({
      where: { id: order_id },
      data: { rider_id, dispatch_status: "ASSIGNED", updated_at: new Date() },
    });
  });
  res.json(order);
};
