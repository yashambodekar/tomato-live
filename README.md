# Tomato Live

A TypeScript delivery backend with an Express API, a BullMQ dispatch worker, PostgreSQL 16 and Redis 7. Dispatch starts from a committed READY event. Riders have 30 seconds to accept an offer. A missing location heartbeat takes a rider offline after 60 seconds.

[Architecture and concurrency](ARCHITECTURE.md) · [Requirements](REQUIREMENTS.md) · [Verification and limitations](PROGRESS.md)

## Public evaluation API

[Swagger UI](https://tomato-live-mqtk.onrender.com/docs) · [OpenAPI JSON](https://tomato-live-mqtk.onrender.com/openapi.json) · [Readiness](https://tomato-live-mqtk.onrender.com/ready) · [Public smoke test](https://github.com/yashambodekar/tomato-live/actions/runs/52137518844)

Use `https://tomato-live-mqtk.onrender.com` as the base URL. The evaluation flag is enabled and the payment provider uses the published test value. Use synthetic data only. The free web service can sleep during inactivity, which pauses the worker as well. Open the readiness URL and wait for a successful response before timing a run. Render lists the free PostgreSQL database expiry as **26 January 2027 at 16:24 UTC**.

The Singapore deployment uses `render.yaml` on `feature/tomato-live`. The startup script applies migrations, supervises the API and BullMQ worker as separate processes, and stops both if one exits. The PostgreSQL and Key Value endpoints are internal. Automatic sync and automatic deploys are off. Apply any future branch changes manually in the Render dashboard. For a new Blueprint, supply the competition signing value below when prompted. The Blueprint generates its own JWT secret.

To verify a disposable deployment, export `API_URL` and `PAYMENT_WEBHOOK_SECRET`, then run `node scripts/smoke.mjs` with Node 24. This creates three test identities and one delivered order and checks payment, dispatch, movement, ETA, pickup and support.

## Test logins

Open [Swagger UI](https://tomato-live-mqtk.onrender.com/docs) in a private window. Expand `POST /api/eval/actors`, select **Try it out**, paste the following JSON and select **Execute**.

```json
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":18.5204,"lng":73.8567},"rider_capacity":2}
```

Each response creates fresh accounts. Save their IDs and tokens for this session. Select **Authorize** and paste the token alone. Sign out and authorize again to change roles. Tokens expire after 12 hours. No shared passwords are needed.

| Token | First action |
|---|---|
| `riders[0].token` | Send a location near the restaurant using `riders[0].id`. Refresh it every five seconds. |
| `customers[0].token` | Create an order using `restaurants[0].id` and a new idempotency key. |
| `restaurants[0].token` | After the signed payment, set ACCEPTED and then READY. |

Continue with the [API walkthrough](#api-walkthrough). Admin access is restricted to operators. For local configuration, see [the environment template](.env.example).

## Feature status

| Scope | Evidence |
|---|---|
| JWT ownership, order creation, payment verification, dispatch and capacity | Implemented. [Integration and Compose checks](https://github.com/yashambodekar/tomato-live/actions/runs/52141471532) passed. |
| Live SSE tracking, changing ETA and Gemini support | Verified on Render with [one synthetic delivery](https://github.com/yashambodekar/tomato-live/actions/runs/52137518844/job/161230760609). |
| Compatible batching, surge-based retry timing and distributed rate limits | Implemented and covered by [integration tests](tests/api.test.ts). |
| Load testing | The isolated local run assigned 300 orders in 116.37 seconds with no duplicate assignments or capacity violations. See [all measured runs](PROGRESS.md), including timeouts under resource contention. Public hosting throughput remains unmeasured. |

## AI usage log

| Date (UTC) | Tool | Work performed |
|---|---|---|
| 26 Dec 2026 | OpenAI Codex | Used the competition brief to design and implement the API, database migrations, worker, tracking, support tools, tests and simulator. Ran tests and investigated build and load-test failures. |
| 27 Dec 2026 | OpenAI Codex | Prepared the Render configuration, deployed the service, verified the public API through GitHub Actions and updated the submission documentation. |
| 27 Dec 2026 | Gemini | The live support endpoint received a Gemini function call for a customer order inquiry. The application validated the selected tool and rendered facts from the authorized order. |

Gemini selects among `get_order_status`, `get_dispatch_status`, `get_rider_location`, `get_order_eta` and `classify_delay_reason`. The server controls order access and computes delay reasons. If the model is unavailable, the response identifies its source as `deterministic`. The earlier fallback-only checks in PROGRESS.md predate the successful live Gemini check.

## Start a disposable evaluation deployment

Use Node 24 and Docker Compose v2. Run the following from the repository root. Configuration writes a new ignored `.env` and refuses to overwrite an existing file. The competition secret below is public test data. Keep this environment isolated from real orders.

```sh
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test node scripts/configure.mjs --eval
docker build -t tomato-live:local .
docker compose up -d --no-build
docker compose ps
curl -f http://localhost:3000/ready
```

Open [Swagger UI](http://localhost:3000/docs) or [OpenAPI JSON](http://localhost:3000/openapi.json). `GET /health` checks the process. `GET /ready` checks SQL and Redis. Check the worker separately with `docker compose logs worker`. Stop with `docker compose down`. Persistent volumes survive restarts.

## Local development and tests

Use a dedicated database and Redis instance. Tests create records, publish jobs and start an in-process worker. Stop other API and worker processes on these services before running Jest. If starting from scratch, create the evaluation environment file above first.

```sh
docker compose up -d --wait postgres redis
npm ci --ignore-scripts
npm run generate
npm run migrate
npm test
npm start
# Second terminal
npm run worker
# Third terminal, after both processes are ready
npm run simulate -- --audit
npm run simulate -- --eval --audit
```

`npm run build` performs strict TypeScript compilation. SQL migrations under `prisma/migrations` are authoritative. `npm run migrate` uses pg, an advisory lock and a checksum ledger. Use this runner consistently. Prisma Client is generated from the corresponding schema and uses the pg driver adapter. Linux generation uses Prisma's bundled WebAssembly without downloading a native migration engine.

The HTTP driver provisions 100 riders, ten restaurants and 100 customers near a random location, updates positions every five seconds, polls offers, signs payments and completes deliveries. The default scenario creates 200 orders. `--eval` schedules 300 over the first 114 seconds of a two-minute window and allows up to 30 seconds of extra drain time. `--audit` checks the same database for duplicate assignments, peak concurrent load and remaining allocations. Use `API_URL` for another server and omit `--audit` if its database is inaccessible. The driver exits nonzero on errors or an incomplete run.

## API walkthrough

Requests and responses are JSON except for SSE. Send `Authorization: Bearer <token>`. JWTs are HS256, issuer `tomato`, UUID `sub`, string `role` and required `exp`. Evaluator tokens last 12 hours. Only the provider webhook, health, documentation and enabled evaluator endpoint are public. Generate a new admin locally with `node scripts/admin.mjs` after building. Keep its output private. Outside evaluation, provision identities in the database and use a trusted issuer with matching claims. There is no public sign-up endpoint.

1. Call `POST /api/eval/actors` with the following body. Restaurants use the supplied coordinates. Riders must ping before becoming eligible. The response contains `riders` with `id`, `token` and `capacity`, plus `restaurants` and `customers` with `id` and `token`.

```json
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":18.5204,"lng":73.8567},"rider_capacity":2}
```

2. As a rider, `POST /api/riders/:id/location` with `{"lat":18.521,"lng":73.856}`. As the customer, `POST /api/orders` with `Idempotency-Key: demo-1` and the following body. Substitute the restaurant UUID. Monetary amounts are positive integer INR paise. Supply `total` alone or line items with `name`, `quantity` and `unit_price`. When both are present they must agree. This mock trusts the supplied item prices. A production storefront must price against its catalog.

```json
{"restaurant_id":"<restaurant UUID>","delivery_location":{"lat":18.53,"lng":73.86},"total":500}
```

3. Sign the exact bytes and post payment. This shell example expects the returned order UUID in `ORDER_ID` and the signing secret in the environment. For local development, `set -a; . ./.env; set +a` loads the generated file.

```sh
body=$(printf '{"id":"%s","type":"payment.succeeded","data":{"order_id":"%s","amount":500}}' "$(openssl rand -hex 16)" "$ORDER_ID")
t=$(date +%s)
sig=$(printf '%s.%s' "$t" "$body" | openssl dgst -sha256 -hmac "$PAYMENT_WEBHOOK_SECRET" -hex | awk '{print $NF}')
curl -sS http://localhost:3000/api/payments/webhook -H 'Content-Type: application/json' \
  -H "X-Signature: t=$t,v1=$sig" --data-binary "$body"
```

4. As the restaurant, call `POST /api/orders/:id/status` with `{"status":"ACCEPTED"}` then `{"status":"READY"}`. The worker offers asynchronously. As the rider, poll `GET /api/riders/:id/offers` for `{"offers":[{"offer_id":"…","order_id":"…"}]}` and call `POST /api/riders/:id/offers/:offerId/accept` with no body. Use the same status endpoint as the assigned rider for `PICKED_UP` then `DELIVERED`.
5. Read `GET /api/orders/:id` as the owning customer, restaurant, assigned rider or admin. A customer can set `CANCELLED` only from PLACED. The restaurant and admin can cancel before pickup. An admin can also advance legal transitions. Payments remain recorded on cancellation. Refunds are outside the mock provider contract.
6. Stream events as the owning customer or admin. An initial `snapshot` and subsequent `update` events contain `order_id`, `status`, `rider_id`, `rider_location`, `eta_minutes` and `timestamp`. Use an SSE client supporting bearer headers. Reconnect after two seconds with a valid token for the current state.

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" "http://localhost:3000/api/orders/$ORDER_ID/track"
```

7. `POST /api/support/ask` with `{"order_id":"<UUID>","question":"Why is it late?"}` as the customer or admin. The response includes a grounded `answer`, `delay_reason`, selected `tool` and `source`. `POST /api/ops/surge` with a coordinate pair as admin returns current demand, available slots, ratio and surge status.

Errors use `{"error":{"code":"KEY_REUSED","message":"KEY_REUSED"}}`. Expect 400 for input, 401 for invalid credentials or signatures, 403 for ownership, 404 for unknown resources, 409 for state conflicts, replays or expired offers, and 429 with Retry-After for throttling. Redis rate limits use 60-second windows by subject and endpoint, or IP for evaluation. Riders have 90 pings and 1,200 inbox reads per minute. Support allows 60 requests per minute.

## Hosting and configuration

Build the Dockerfile once. Supply the same environment to a one-shot `npm run migrate` job, then run `npm start` and `npm run worker` as long-running services from that image. Expose only the API behind HTTPS, disable proxy buffering for SSE and set idle timeouts above ten seconds. Use private service URLs, TLS where required, Redis noeviction and persistent storage. Compose provides the same layout on a single host. For a non-evaluation environment run `node scripts/configure.mjs` without flags and configure real secrets through the host's secret manager.

| Setting | Meaning |
|---|---|
| DATABASE_URL, REDIS_URL | Required PostgreSQL and Redis URLs. Compose substitutes internal hostnames. |
| POSTGRES_PASSWORD | Compose database password. Use URL-safe random characters. |
| JWT_SECRET | Required, at least 32 characters. Generate a high-entropy secret. |
| PAYMENT_WEBHOOK_SECRET | Required, at least 12 characters. Use the published test value only on the evaluator. |
| ENABLE_EVAL | Defaults to false. Set true on the evaluator only. |
| PORT | HTTP listener, default 3000. |
| RADIUS_KM, ROAD_FACTOR, SPEED_KMH | Defaults 5, 1.3 and 22. |
| GEMINI_API_KEY, GEMINI_MODEL | Optional. Model defaults to gemini-2.5-flash. With a key the question goes to Gemini for function selection. Missing keys or failed calls use deterministic selection. |
| API_URL | Optional simulator base URL without a trailing slash. |
