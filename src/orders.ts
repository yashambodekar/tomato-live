import type { orders } from "@prisma/client";
import { createHash } from "node:crypto";
import { z } from "zod";
import { db, ensure, id, point, type Tx } from "./core.js";
import type { Actor } from "./auth.js";
import type { RequestHandler } from "express";

export async function locked(tx: Tx, orderId: string) {
  const [order] = await tx.$queryRaw<
    (orders & { search_job: string | null })[]
  >`SELECT * FROM orders WHERE id=${orderId} FOR UPDATE`;
  ensure(order, 404, "ORDER_NOT_FOUND");
  return order;
}
export async function owned(actor: Actor, orderId: string) {
  const o = await db.orders.findUnique({ where: { id: orderId } });
  ensure(o, 404, "ORDER_NOT_FOUND");
  ensure(
    actor.role === "admin" ||
      (actor.role === "customer" && actor.sub === o.customer_id) ||
      (actor.role === "restaurant" && actor.sub === o.restaurant_id) ||
      (actor.role === "rider" && actor.sub === o.rider_id),
    403,
    "NOT_YOUR_ORDER",
  );
  return o;
}
export async function enqueue(
  tx: Tx,
  order_id: string,
  kind: "search" | "expire" | "notify",
  attempt = 0,
  due_at = new Date(),
  offer_id?: string,
) {
  const event = await tx.outbox_events.create({
    data: { order_id, kind, attempt, due_at, offer_id },
  });
  if (kind === "search")
    await tx.$executeRaw`UPDATE orders SET search_job=${event.id},updated_at=clock_timestamp() WHERE id=${order_id}`;
}
const price = z.number().int().positive().max(1_000_000_000);
const item = z.object({
  name: z.string().trim().min(1).max(120),
  quantity: z.number().int().min(1).max(1000),
  unit_price: price,
});
const input = z.strictObject({
  restaurant_id: id,
  delivery_location: point,
  items: z.array(item).min(1).max(100).optional(),
  total: price.optional(),
});
export const createOrder: RequestHandler = async (req, res) => {
  const key = z
    .string()
    .trim()
    .min(1)
    .max(200)
    .parse(req.get("Idempotency-Key"));
  const data = input.parse(req.body);
  const total = price.parse(
    data.items?.reduce((s, i) => s + i.unit_price * i.quantity, 0) ??
      data.total,
  );
  ensure(
    data.total === undefined || total === data.total,
    400,
    "TOTAL_MISMATCH",
  );
  const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  const customer_id = req.actor.sub;
  const result = await db.$transaction(async (tx) => {
    // Serialize only the key in this customer's namespace. The unique PK also persists across restarts.
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${customer_id + key},0))`;
    const existing = await tx.idempotency_keys.findUnique({
      where: { customer_id_key: { customer_id, key } },
    });
    if (existing) {
      ensure(existing.hash === hash, 409, "KEY_REUSED");
      return {
        status: 200,
        order: await tx.orders.findUniqueOrThrow({
          where: { id: existing.order_id },
        }),
      };
    }
    ensure(
      await tx.restaurants.findUnique({ where: { id: data.restaurant_id } }),
      404,
      "RESTAURANT_NOT_FOUND",
    );
    const order = await tx.orders.create({
      data: {
        customer_id,
        restaurant_id: data.restaurant_id,
        total,
        ...data.delivery_location,
      },
    });
    const order_id = order.id;
    await tx.idempotency_keys.create({
      data: { customer_id, key, hash, order_id },
    });
    if (data.items)
      await tx.order_items.createMany({
        data: data.items.map((i) => ({ ...i, order_id })),
      });
    await tx.order_status_history.create({
      data: { order_id, status: order.status, actor_id: customer_id },
    });
    return { status: 201, order };
  });
  res.status(result.status).json(result.order);
};
export async function releasePending(
  tx: Tx,
  offer: { id: string; rider_id: string },
  status: "EXPIRED" | "CANCELLED",
) {
  await tx.riders.update({
    where: { id: offer.rider_id },
    data: { reserved: { decrement: 1 } },
  });
  await tx.dispatch_offers.update({
    where: { id: offer.id },
    data: { status },
  });
}
const path = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"];
export const changeStatus: RequestHandler = async (req, res) => {
  const { status } = z
    .object({
      status: z.enum([
        "ACCEPTED",
        "READY",
        "PICKED_UP",
        "DELIVERED",
        "CANCELLED",
      ]),
    })
    .parse(req.body);
  const order_id = id.parse(req.params.id);
  const { role, sub } = req.actor;
  const result = await db.$transaction(async (tx) => {
    const o = await locked(tx, order_id);
    const cancel = status === "CANCELLED";
    const restaurant = role === "restaurant" && o.restaurant_id === sub;
    const rider = role === "rider" && o.rider_id === sub;
    const customer = role === "customer" && o.customer_id === sub;
    ensure(
      role === "admin" ||
        (cancel
          ? restaurant || customer
          : ["ACCEPTED", "READY"].includes(status)
            ? restaurant
            : rider),
      403,
      "FORBIDDEN",
    );
    if (cancel) {
      ensure(
        (customer ? ["PLACED"] : ["PLACED", "ACCEPTED", "READY"]).includes(
          o.status,
        ),
        409,
        "CANNOT_CANCEL",
      );
    } else {
      ensure(
        path[path.indexOf(o.status) + 1] === status,
        409,
        "ILLEGAL_TRANSITION",
      );
      ensure(o.payment_status === "PAID", 409, "PAYMENT_REQUIRED");
      if (status === "PICKED_UP") ensure(o.rider_id, 409, "RIDER_REQUIRED");
    }
    let dispatch_status = o.dispatch_status;
    if (status === "READY") {
      dispatch_status = "SEARCHING";
      await enqueue(tx, order_id, "search");
    }
    if (cancel || status === "DELIVERED") {
      dispatch_status = "CLOSED";
      const pending = await tx.dispatch_offers.findFirst({
        where: { order_id, status: "PENDING" },
      });
      if (pending) await releasePending(tx, pending, "CANCELLED");
      if (o.rider_id) {
        const released = await tx.order_assignments.updateMany({
          where: { order_id, released_at: null },
          data: { released_at: new Date() },
        });
        if (released.count)
          await tx.riders.update({
            where: { id: o.rider_id },
            data: { active: { decrement: 1 } },
          });
      }
    }
    await tx.order_status_history.create({
      data: { order_id, status, actor_id: sub },
    });
    await enqueue(tx, order_id, "notify");
    return tx.orders.update({
      where: { id: order_id },
      data: {
        status,
        dispatch_status,
        status_at: new Date(),
        updated_at: new Date(),
      },
    });
  });
  res.json(result);
};
