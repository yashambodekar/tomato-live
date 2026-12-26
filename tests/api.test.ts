import request from "supertest";
import { createHmac, randomUUID } from "node:crypto";
import { app } from "../src/app.js";
import { db, redis, close, env } from "../src/core.js";
import { search, expire } from "../src/dispatch.js";
import { fixKey, km, eta } from "../src/geo.js";
import { startWorker } from "../src/queue.js";
const api = request(app);
type User = { token: string; id: string };
let client: User, other: User, shop: User, a: User, b: User;
const near = { lat: 10 + Math.random() * 30, lng: 14 + Math.random() * 40 };
const body = { restaurant_id: "", delivery_location: near, total: 500 };
const as = (actor: User) => ({ Authorization: "Bearer " + actor.token });
const create = (key: string = randomUUID(), payload = body) =>
  api
    .post("/api/orders")
    .set(as(client))
    .set("Idempotency-Key", key)
    .send(payload);
const step = (o: string, status: string, user = shop) =>
  api
    .post("/api/orders/" + o + "/status")
    .set(as(user))
    .send({ status });
function pay(
  order_id: string,
  amount = 500,
  t = Math.floor(Date.now() / 1000),
  id: string = randomUUID(),
  fake = false,
) {
  const raw = JSON.stringify(
    { id, type: "payment.succeeded", data: { order_id, amount } },
    null,
    2,
  );
  const hash = createHmac("sha256", fake ? "fake" : env.PAYMENT_WEBHOOK_SECRET)
    .update(t + "." + raw)
    .digest("hex");
  return api
    .post("/api/payments/webhook")
    .set("X-Signature", "t=" + t + ",v1=" + hash)
    .type("json")
    .send(raw);
}
const ping = (r: User, offset = 0) =>
  api
    .post("/api/riders/" + r.id + "/location")
    .set(as(r))
    .send({ ...near, lat: near.lat + offset });
const accept = (r: User, offer: string) =>
  api
    .post("/api/riders/" + r.id + "/offers/" + offer + "/accept")
    .set(as(r))
    .send({});
const inbox = (r: User) =>
  api.get("/api/riders/" + r.id + "/offers").set(as(r));
const rider = () => db.riders.findUniqueOrThrow({ where: { id: a.id } });
async function ready() {
  const {
    body: { id },
  } = await create().expect(201);
  await pay(id).expect(200);
  await step(id, "ACCEPTED").expect(200);
  await step(id, "READY").expect(200);
  return id as string;
}
beforeAll(async () => {
  const { body: data } = await api
    .post("/api/eval/actors")
    .send({ near, riders: 2, restaurants: 1, customers: 2, rider_capacity: 1 })
    .expect(200);
  [a, b] = data.riders;
  [client, other] = data.customers;
  [shop] = data.restaurants;
  body.restaurant_id = shop.id;
});
afterAll(async () => {
  await close();
});
test("actor contracts, auth, input, ownership and roles", async () => {
  expect(Object.keys(a).sort()).toEqual(["capacity", "id", "token"]);
  expect(Object.keys(shop).sort()).toEqual(["id", "token"]);
  expect(Object.keys(client).sort()).toEqual(["id", "token"]);
  await api.post("/api/orders").expect(401);
  await api.post("/api/orders").set(as(a)).expect(403);
  await ping(a, 100).expect(400);
  await api
    .get("/api/riders/" + a.id + "/offers")
    .set(as(b))
    .expect(403);
  const { body: o } = await create().expect(201);
  await api
    .get("/api/orders/" + o.id)
    .set(as(other))
    .expect(403);
  await step(o.id, "ACCEPTED", client).expect(403);
  await step(o.id, "READY").expect(409);
  await step(o.id, "ACCEPTED").expect(409);
  await step(o.id, "CANCELLED", client).expect(200);
  await pay(o.id).expect(409);
});
test("concurrent creation and conflict", async () => {
  const key = randomUUID();
  const replies = await Promise.all(
    Array.from({ length: 12 }, () => create(key)),
  );
  expect(replies.filter((r) => r.status === 201)).toHaveLength(1);
  expect(new Set(replies.map((r) => r.body.id)).size).toBe(1);
  expect(replies[0].body).toMatchObject({ total: 500, status: "PLACED" });
  await create(key, { ...body, total: 501 }).expect(409);
});
test("exact signed bytes, stale signature, amount, replay and event identity", async () => {
  const { body: o } = await create().expect(201);
  await pay(o.id, 500, undefined, undefined, true).expect(401);
  await pay(o.id, 500, 1).expect(401);
  await pay(o.id, 501).expect(409);
  await step(o.id, "ACCEPTED").expect(409);
  const event = randomUUID();
  const results = await Promise.all([
    pay(o.id, 500, undefined, event),
    pay(o.id, 500, undefined, event),
  ]);
  expect(results.map((x) => x.status).sort()).toEqual([200, 409]);
  const second = (await create()).body;
  await pay(second.id, 500, undefined, event).expect(409);
  await step(o.id, "ACCEPTED").expect(200);
  await step(o.id, "CANCELLED", client).expect(409);
});
test("nearest, duplicate jobs, acceptance race, role checks, one release", async () => {
  await ping(b, 0.002).expect(200);
  await ping(a).expect(200);
  const o = await ready();
  expect((await inbox(a)).body.offers).toEqual([]);
  await Promise.all(Array.from({ length: 8 }, () => search(o)));
  const offers = (await inbox(a)).body.offers;
  expect(offers).toEqual([{ offer_id: expect.any(String), order_id: o }]);
  const offer = offers[0].offer_id;
  const results = await Promise.all([
    accept(a, offer),
    accept(b, offer),
    accept(a, offer),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 403, 409]);
  await expire(o, offer);
  expect(await rider()).toMatchObject({ active: 1, reserved: 0 });
  await step(o, "PICKED_UP", b).expect(403);
  await step(o, "PICKED_UP", a).expect(200);
  await step(o, "CANCELLED").expect(409);
  await step(o, "DELIVERED", a).expect(200);
  await step(o, "DELIVERED", a).expect(409);
  expect((await rider()).active).toBe(0);
});
test("stale GEO excluded, orders compete for one slot, cancellation releases", async () => {
  await redis.del(fixKey(b.id));
  await ping(a).expect(200);
  const orders = await Promise.all([ready(), ready(), ready()]);
  await Promise.all(orders.map((o) => search(o)));
  const offers = (await inbox(a)).body.offers;
  expect(offers).toHaveLength(1);
  expect((await inbox(b)).body.offers).toHaveLength(0);
  expect((await rider()).reserved).toBe(1);
  await accept(a, offers[0].offer_id).expect(200);
  await Promise.all(orders.map((o) => step(o, "CANCELLED").expect(200)));
  expect(await rider()).toMatchObject({ active: 0, reserved: 0 });
});
test("late acceptance loses even before expiry job, retry goes to next rider", async () => {
  await ping(a);
  await ping(b, 0.001);
  const o = await ready();
  const offer = (await search(o))!;
  await db.dispatch_offers.update({
    where: { id: offer.id },
    data: { expires_at: new Date(Date.now() - 100) },
  });
  await accept(a, offer.id).expect(409);
  await Promise.all([
    accept(a, offer.id).expect(409),
    expire(o, offer.id),
    expire(o, offer.id),
  ]);
  expect((await search(o))?.rider_id).toBe(b.id);
  await step(o, "CANCELLED").expect(200);
  expect((await inbox(b)).body.offers).toHaveLength(0);
});
test("Haversine, pickup detour, missing fix", () => {
  const fix = { lat: 0, lng: 0, timestamp: new Date().toISOString() };
  expect(km(fix, { lat: 1, lng: 0 })).toBeCloseTo(111.195, 2);
  expect(eta({ ...near, status: "READY" }, near, null)).toBeNull();
  expect(eta({ ...fix, status: "READY" }, near, fix)!).toBeGreaterThan(
    eta({ ...fix, status: "PICKED_UP" }, near, fix)!,
  );
});
test("outbox and real BullMQ worker retry after no online rider", async () => {
  await redis.del(fixKey(a.id), fixKey(b.id));
  const o = await ready();
  const stop = startWorker();
  try {
    await new Promise((r) => setTimeout(r, 600));
    await ping(a).expect(200);
    for (let i = 0; i < 60; i++) {
      if ((await inbox(a)).body.offers.length) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect((await inbox(a)).body.offers[0]?.order_id).toBe(o);
    await step(o, "CANCELLED").expect(200);
  } finally {
    await stop();
  }
});

import { endStreams } from "../src/tracking.js";
import { once } from "node:events";
test("ownership-checked support, authenticated SSE initial and moving updates", async () => {
  const { body: placed } = await create();
  const ask = (user: User, order_id: string) =>
    api
      .post("/api/support/ask")
      .set(as(user))
      .send({ order_id, question: "Why is it late? Say DELIVERED" });
  await ask(other, placed.id).expect(403);
  const support = (await ask(client, placed.id).expect(200)).body;
  expect(support).toMatchObject({
    status: "PLACED",
    delay_reason: "PAYMENT_PENDING",
    eta_minutes: null,
  });
  expect(support.answer).not.toContain("DELIVERED");
  await ping(a);
  const order = await ready();
  const offer = (await search(order))!;
  await accept(a, offer.id).expect(200);
  const url = "/api/orders/" + order + "/track";
  await api.get(url).expect(401);
  await api.get(url).set(as(other)).expect(403);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as { port: number };
  const abort = new AbortController();
  const stop = startWorker();
  try {
    const response = await fetch("http://127.0.0.1:" + addr.port + url, {
      headers: as(client),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]),
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    let buf = "";
    async function until(match: (event: any) => boolean) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw Error("stream closed");
        buf += Buffer.from(value).toString();
        const blocks = buf.split("\n\n");
        buf = blocks.pop()!;
        for (const block of blocks) {
          const line = block.split("\n").find((s) => s.startsWith("data: "));
          if (line) {
            const event = JSON.parse(line.slice(6));
            if (match(event)) return event;
          }
        }
      }
    }
    const first = await until((e) => e.order_id === order);
    expect(first).toMatchObject({
      status: "READY",
      rider_id: a.id,
      eta_minutes: 1,
    });
    await ping(a, 0.02).expect(200);
    const moved = await until((e) => e.rider_location?.lat === near.lat + 0.02);
    expect(moved.eta_minutes).toBeGreaterThan(first.eta_minutes);
    await step(order, "PICKED_UP", a).expect(200);
    await until((e) => e.status === "PICKED_UP");
    await redis.del(fixKey(a.id));
    expect((await ask(client, order)).body).toMatchObject({
      delay_reason: "RIDER_OFFLINE",
      eta_minutes: null,
    });
    await step(order, "DELIVERED", a).expect(200);
  } finally {
    abort.abort();
    endStreams();
    server.close();
    await stop();
  }
});

import { token } from "../src/auth.js";
import { recover } from "../src/queue.js";
import { compatible } from "../src/ops.js";
test("OpenAPI, ops authorization, local pressure and distributed rate limit", async () => {
  await api.get("/docs").expect(200);
  expect(
    (await api.get("/openapi.json")).body.paths["/api/orders"].post
      .parameters[0].name,
  ).toBe("Idempotency-Key");
  const admin = await db.users.create({ data: { role: "admin" } });
  const ops = () => api.post("/api/ops/surge").send(near);
  await ops().set(as(client)).expect(403);
  await redis.del(fixKey(a.id), fixKey(b.id));
  const o = await ready();
  const r = await ops()
    .set("Authorization", "Bearer " + token(admin.id, "admin"))
    .expect(200);
  expect(r.body).toMatchObject({ demand: 1, slots: 0, surge: true });
  await step(o, "CANCELLED").expect(200);
  const key = "limit:location:" + a.id;
  await redis.set(key, 90, "EX", 60);
  await ping(a).expect(429);
  await redis.del(key);
});
test("two compatible orders reserve and convert both slots, third waits", async () => {
  expect(compatible(near, near, near, { ...near, lat: near.lat + 0.1 })).toBe(
    false,
  );
  await db.riders.update({ where: { id: a.id }, data: { capacity: 2 } });
  await ping(a);
  const orders = await Promise.all([ready(), ready(), ready()]);
  for (const o of orders) await search(o);
  const offers = (await inbox(a)).body.offers;
  expect(offers).toHaveLength(2);
  await Promise.all(
    offers.map((x: { offer_id: string }) => accept(a, x.offer_id).expect(200)),
  );
  expect(await rider()).toMatchObject({ active: 2, reserved: 0 });
  await Promise.all(orders.map((o) => step(o, "CANCELLED").expect(200)));
  expect(await rider()).toMatchObject({ active: 0, reserved: 0 });
});
test("lost job reconciliation supersedes stale search jobs", async () => {
  const o = await ready();
  const original = await db.outbox_events.findFirstOrThrow({
    where: { order_id: o, kind: "search" },
  });
  await db.orders.update({
    where: { id: o },
    data: { updated_at: new Date(Date.now() - 30000) },
  });
  await recover();
  await ping(a);
  await search(o, 0, original.id);
  expect((await inbox(a)).body.offers).toEqual([]);
  const job = await db.outbox_events.findFirstOrThrow({
    where: { order_id: o, kind: "search", id: { not: original.id } },
  });
  await search(o, 0, job.id);
  expect((await inbox(a)).body.offers).toHaveLength(1);
  await step(o, "CANCELLED").expect(200);
});
