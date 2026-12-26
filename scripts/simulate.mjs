import "dotenv/config";
import { randomUUID, createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
const evaluation = process.argv.includes("--eval");
const total = evaluation ? 300 : 200;
const windowMs = evaluation ? 120000 : 40000;
const base =
  process.env.API_URL || "http://localhost:" + (process.env.PORT || 3000);
const near = {
  lat: 18.52 + Math.random() * 0.5,
  lng: 73.85 + Math.random() * 0.5,
};
let errors = 0,
  requests = 0,
  duplicates = 0,
  overloads = 0,
  delivered = 0;
const assigned = new Set(),
  ready = new Map(),
  load = new Map(),
  latencies = [],
  tasks = [];
async function http(path, actor, data, extra = {}) {
  requests++;
  const result = await fetch(base + "/api/" + path, {
    method: data ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(actor ? { Authorization: "Bearer " + actor.token } : {}),
      ...extra,
    },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  if (!result.ok)
    throw Error(path + " " + result.status + " " + (await result.text()));
  return result.json();
}
const record = (err) => {
  if (++errors <= 5) console.error(err.message);
};
const { riders, restaurants, customers } = await http("eval/actors", null, {
  riders: 100,
  restaurants: 10,
  customers: 100,
  near,
  rider_capacity: 2,
});
function move(r, i, step) {
  const angle = i * 2.4 + step * 0.04,
    dist = 0.001 + 0.00008 * i;
  return http("riders/" + r.id + "/location", r, {
    lat: near.lat + Math.cos(angle) * dist,
    lng: near.lng + Math.sin(angle) * dist,
  });
}
const status = (id, who, status) =>
  http("orders/" + id + "/status", who, { status });
async function create(i) {
  const shop = restaurants[i % 10];
  const { id, total } = await http(
    "orders",
    customers[i % 100],
    {
      restaurant_id: shop.id,
      total: 500,
      delivery_location: {
        lat: near.lat + 0.01 + Math.random() * 0.004,
        lng: near.lng + 0.01 + Math.random() * 0.004,
      },
    },
    { "Idempotency-Key": randomUUID() },
  );
  const t = Math.floor(Date.now() / 1000);
  const event = {
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id: id, amount: total },
  };
  const sig = createHmac("sha256", process.env.PAYMENT_WEBHOOK_SECRET)
    .update(t + "." + JSON.stringify(event))
    .digest("hex");
  await http("payments/webhook", null, event, {
    "X-Signature": "t=" + t + ",v1=" + sig,
  });
  await status(id, shop, "ACCEPTED");
  ready.set(id, Date.now());
  await status(id, shop, "READY");
}
async function deliver(r, id) {
  await sleep(1200);
  await status(id, r, "PICKED_UP");
  await sleep(2000);
  await status(id, r, "DELIVERED");
  load.set(r.id, load.get(r.id) - 1);
  delivered++;
}
async function poll(r) {
  const path = "riders/" + r.id + "/offers";
  const { offers } = await http(path, r);
  for (const { order_id: id, offer_id } of offers) {
    if (!ready.has(id)) continue;
    await http(path + "/" + offer_id + "/accept", r, {});
    if (assigned.has(id)) duplicates++;
    assigned.add(id);
    latencies.push(Date.now() - ready.get(id));
    const n = (load.get(r.id) || 0) + 1;
    load.set(r.id, n);
    if (n > r.capacity) overloads++;
    tasks.push(deliver(r, id).catch(record));
  }
}
await Promise.all(riders.map((r, i) => move(r, i, 0)));
const start = Date.now();
const elapsed = () => Date.now() - start;
let creating = true;
const loops = riders.map(async (r, i) => {
  await sleep(i * 8);
  let next = 5000 + i * 8,
    step = 0;
  while (elapsed() < windowMs + 30000 && (creating || delivered < total)) {
    if (elapsed() >= next) {
      await move(r, i, ++step).catch(record);
      next += 5000;
    }
    await poll(r).catch(record);
    await sleep(800);
  }
});
for (let i = 0; i < total; i++) {
  await sleep(Math.max(0, ((windowMs - 6000) * i) / total - elapsed()));
  tasks.push(create(i).catch(record));
}
await Promise.all(tasks);
creating = false;
await Promise.all(loops);
await Promise.all(tasks);
const seconds = elapsed() / 1000;
latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.ceil(p * latencies.length) - 1];
const stats = {
  seconds,
  requests,
  orders: total,
  assigned: assigned.size,
  delivered,
  orders_per_second: +(delivered / seconds).toFixed(2),
  ready_to_accept_ms: { p50: pct(0.5), p95: pct(0.95), max: pct(1) },
  duplicates,
  overloads,
  errors,
};
if (process.argv.includes("--audit")) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const {
    rows: [audit],
  } = await client.query(
    `WITH a AS (SELECT * FROM order_assignments WHERE order_id=ANY($1)),
 events AS (SELECT rider_id,created_at AS ts,1 AS n FROM a UNION ALL SELECT rider_id,released_at,-1 FROM a WHERE released_at IS NOT NULL),
 loads AS (SELECT rider_id,sum(n) OVER(PARTITION BY rider_id ORDER BY ts,n) AS load FROM events)
 SELECT (SELECT count(*)::int FROM a) AS assignments,
 (SELECT count(*)::int-count(distinct order_id)::int FROM a) AS duplicates,
 (SELECT count(*)::int FROM loads JOIN riders r ON r.id=rider_id WHERE load>capacity) AS overloads,
 (SELECT max(load)::int FROM loads) AS peak_load,
 (SELECT count(*)::int FROM a WHERE released_at IS NULL) AS unreleased`,
    [[...ready.keys()]],
  );
  await client.end();
  stats.audit = audit;
  if (
    audit.assignments !== total ||
    audit.duplicates ||
    audit.overloads ||
    audit.unreleased
  )
    process.exitCode = 1;
}
console.log(JSON.stringify(stats, null, 2));
if (errors || overloads || duplicates || delivered !== total)
  process.exitCode = 1;
