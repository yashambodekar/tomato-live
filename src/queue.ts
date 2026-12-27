import { Queue, Worker } from "bullmq";
import { db, env, redis, log } from "./core.js";
import { expire, search } from "./dispatch.js";
import type { outbox_events } from "@prisma/client";
const name = "tomato-dispatch";
const connection = { url: env.REDIS_URL };
export async function relay(queue: Queue) {
  return db.$transaction(async (tx) => {
    const batch = await tx.$queryRaw<
      outbox_events[]
    >`SELECT * FROM outbox_events WHERE sent_at IS NULL ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED`;
    if (!batch.length) return 0;
    const jobs = batch
      .filter((e) => e.kind !== "notify")
      .map((e) => ({
        name: e.kind,
        data: e,
        opts: {
          jobId: e.id,
          delay: Math.max(0, e.due_at.getTime() - Date.now()),
          attempts: 8,
          backoff: { type: "exponential", delay: 250 },
          removeOnComplete: 5000,
          removeOnFail: 1000,
        },
      }));
    if (jobs.length) await queue.addBulk(jobs);
    const signals = redis.pipeline();
    for (const e of batch)
      if (e.kind === "notify")
        signals.publish("tracking", "order:" + e.order_id);
    if (signals.length && (await signals.exec())?.some(([err]) => err))
      throw Error("publish failed");
    await tx.outbox_events.updateMany({
      where: { id: { in: batch.map((e) => e.id) } },
      data: { sent_at: new Date() },
    });
    return batch.length;
  });
}
export function startWorker() {
  const queue = new Queue(name, { connection });
  const worker = new Worker<outbox_events>(
    name,
    async (job) => {
      const e = job.data;
      if (e.kind === "search") await search(e.order_id, e.attempt, e.id);
      else if (e.offer_id) await expire(e.order_id, e.offer_id);
    },
    { connection, concurrency: 10 },
  );
  worker.on("failed", (job, err) =>
    log.error({ job: job?.id, err }, "job failed"),
  );
  worker.on("error", (err) => log.error({ err }, "worker error"));
  queue.on("error", (err) => log.error({ err }, "queue error"));
  let stopping = false,
    maintenance = 0;
  const loop = (async () => {
    while (!stopping) {
      try {
        if (Date.now() > maintenance) {
          maintenance = Date.now() + 15000;
          await recover();
        }
        if ((await relay(queue)) === 100) continue;
      } catch (err) {
        log.error({ err }, "relay failed");
        await new Promise((r) => setTimeout(r, 1000));
      }
      await new Promise((r) => setTimeout(r, 75));
    }
  })();
  return async () => {
    stopping = true;
    await loop;
    await worker.close();
    await queue.close();
  };
}

import { enqueue } from "./orders.js";
// Reconstruct overdue jobs from authoritative state after exhausted retries or lost Redis data.
export async function recover() {
  await db.$transaction(async (tx) => {
    const stranded = await tx.$queryRaw<
      { id: string; offer_id: string | null }[]
    >`
 SELECT o.id,f.id AS offer_id FROM orders o LEFT JOIN dispatch_offers f ON f.order_id=o.id AND f.status='PENDING'
 WHERE (o.dispatch_status='SEARCHING' AND o.updated_at<clock_timestamp()-interval '20 seconds')
 OR (o.dispatch_status='OFFERED' AND f.expires_at<clock_timestamp()-interval '5 seconds')
 LIMIT 100 FOR UPDATE OF o SKIP LOCKED`;
    for (const o of stranded)
      await enqueue(
        tx,
        o.id,
        o.offer_id ? "expire" : "search",
        0,
        new Date(),
        o.offer_id ?? undefined,
      );
  });
  await db.$executeRaw`DELETE FROM outbox_events WHERE id IN (SELECT id FROM outbox_events WHERE sent_at<now()-interval '1 day' LIMIT 1000)`;
  await redis.eval(
    `
 local ids=redis.call('ZRANGEBYSCORE',KEYS[1],'-inf',ARGV[1],'LIMIT',0,1000)
 for _,id in ipairs(ids) do
   if redis.call('EXISTS','fix:'..id)==0 then
     redis.call('ZREM',KEYS[1],id)
     redis.call('ZREM',KEYS[2],id)
   end
 end
 return #ids`,
    2,
    "tomato:seen",
    "tomato:positions",
    Date.now() - 60000,
  );
}
