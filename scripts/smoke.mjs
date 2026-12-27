// Run only on disposable evaluation services. No production credentials needed.
import assert from "node:assert/strict";
import { randomUUID, createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const base = process.env.API_URL || "http://localhost:3000";
const secret = process.env.PAYMENT_WEBHOOK_SECRET;
assert(secret, "Set PAYMENT_WEBHOOK_SECRET");
async function api(path, actor, body, headers = {}, expected = 200) {
  const response = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(actor ? { Authorization: "Bearer " + actor.token } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(90000),
  });
  assert.equal(response.status, expected, path + " HTTP " + response.status);
  return response.json();
}
assert.equal((await api("/ready")).ready, true);
assert((await api("/openapi.json")).paths["/api/orders/{id}/track"]);
assert((await fetch(base + "/docs")).ok);
console.log("Readiness, OpenAPI and docs passed");
const near = { lat: 12.2 + Math.random(), lng: 76 + Math.random() };
const {
  customers: [customer],
  restaurants: [shop],
  riders: [rider],
} = await api("/api/eval/actors", null, {
  customers: 1,
  restaurants: 1,
  riders: 1,
  rider_capacity: 2,
  near,
});
const key = { "Idempotency-Key": randomUUID() };
const data = {
  restaurant_id: shop.id,
  total: 500,
  delivery_location: { ...near, lat: near.lat + 0.01 },
};
const order = await api("/api/orders", customer, data, key, 201);
const path = "/api/orders/" + order.id;
const riderPath = "/api/riders/" + rider.id;
const status = (actor, status, expected) =>
  api(path + "/status", actor, { status }, {}, expected);
assert.equal((await api("/api/orders", customer, data, key)).id, order.id);
await status(shop, "ACCEPTED", 409);
const payment = {
  id: randomUUID(),
  type: "payment.succeeded",
  data: { order_id: order.id, amount: order.total },
};
const t = Math.floor(Date.now() / 1000);
const signature = createHmac("sha256", secret)
  .update(t + "." + JSON.stringify(payment))
  .digest("hex");
const signed = { "X-Signature": "t=" + t + ",v1=" + signature };
await api("/api/payments/webhook", null, payment, signed);
await api("/api/payments/webhook", null, payment, signed, 409);
await status(shop, "ACCEPTED");
await api(riderPath + "/location", rider, near);
await status(shop, "READY");
console.log(
  "Ownership-scoped creation, payment gate, signature and replay checks passed",
);
let offer;
for (let i = 0; i < 25 && !offer; i++) {
  await sleep(350);
  const { offers } = await api(riderPath + "/offers", rider);
  offer = offers.find((item) => item.order_id === order.id);
}
assert(offer, "No offer arrived");
const accept = riderPath + "/offers/" + offer.offer_id + "/accept";
await api(accept, rider, {});
await api(accept, rider, {}, {}, 409);
const abort = new AbortController();
try {
  const stream = await fetch(base + path + "/track", {
    headers: { Authorization: "Bearer " + customer.token },
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
  });
  assert.match(stream.headers.get("content-type"), /text\/event-stream/);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  async function next(matches) {
    for (;;) {
      const idx = buffer.indexOf("\n\n");
      if (idx < 0) {
        const { value, done } = await reader.read();
        assert(!done, "Stream closed early");
        buffer += value;
        continue;
      }
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const line = block.split("\n").find((s) => s.startsWith("data: "));
      if (line) {
        const event = JSON.parse(line.slice(6));
        assert.equal(event.order_id, order.id);
        if (matches(event)) return event;
      }
    }
  }
  const initial = await next((event) => event.rider_id === rider.id);
  assert(initial.eta_minutes > 0);
  const moved = { ...near, lat: near.lat - 0.015 };
  await api(riderPath + "/location", rider, moved);
  const update = await next((event) => event.rider_location?.lat === moved.lat);
  assert(update.eta_minutes > initial.eta_minutes);
  await status(rider, "PICKED_UP");
  await next((event) => event.status === "PICKED_UP");
  console.log(
    "Dispatch, double accept rejection, live movement, ETA and pickup passed",
  );
} finally {
  abort.abort();
}
const support = await api("/api/support/ask", customer, {
  order_id: order.id,
  question: "Where is my order?",
});
assert.equal(support.status, "PICKED_UP");
await status(rider, "DELIVERED");
assert.equal((await api(path, customer)).status, "DELIVERED");
console.log("Support and delivery passed", support.source);
