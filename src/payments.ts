import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { RequestHandler } from "express";
import { db, ensure, env, id, Fault } from "./core.js";
import { locked, enqueue } from "./orders.js";

export const webhook: RequestHandler = async (req, res) => {
  const sig = /^t=(\d{1,12}),v1=([a-fA-F0-9]{64})$/.exec(
    req.get("X-Signature") ?? "",
  );
  ensure(sig && Buffer.isBuffer(req.body), 401, "BAD_SIGNATURE");
  const digest = createHmac("sha256", env.PAYMENT_WEBHOOK_SECRET)
    .update(sig[1] + ".")
    .update(req.body)
    .digest();
  ensure(
    timingSafeEqual(digest, Buffer.from(sig[2], "hex")),
    401,
    "BAD_SIGNATURE",
  );
  ensure(
    Math.abs(Date.now() / 1000 - Number(sig[1])) <= 300,
    401,
    "STALE_SIGNATURE",
  );
  let input;
  try {
    input = JSON.parse(req.body.toString("utf8"));
  } catch {
    throw new Fault(400, "INVALID_JSON");
  }
  const {
    id: event_id,
    data: { order_id, amount },
  } = z
    .object({
      id: z.string().min(1).max(200),
      type: z.literal("payment.succeeded"),
      data: z.object({ order_id: id, amount: z.number().int().positive() }),
    })
    .parse(input);
  await db.$transaction(async (tx) => {
    const o = await locked(tx, order_id);
    ensure(o.total === amount, 409, "AMOUNT_MISMATCH");
    ensure(
      o.status === "PLACED" && o.payment_status === "PENDING",
      409,
      "PAYMENT_ALREADY_SETTLED_OR_CLOSED",
    );
    const event = await tx.payment_events.createMany({
      data: [{ id: event_id, order_id, amount }],
      skipDuplicates: true,
    });
    ensure(event.count, 409, "REPLAYED_EVENT");
    await tx.payments.create({ data: { event_id, order_id, amount } });
    await tx.orders.update({
      where: { id: order_id },
      data: { payment_status: "PAID", updated_at: new Date() },
    });
    await enqueue(tx, order_id, "notify");
  });
  res.json({ received: true });
};
