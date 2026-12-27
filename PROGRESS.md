# Implementation and verification

## Completed

- Connected public repository started at c28c6cd. Work is isolated on feature/tomato-live.
- Implemented the API, separate worker, payments, live tracking, support tools and bonus features. See REQUIREMENTS.md and ARCHITECTURE.md.
- Local PostgreSQL 16 and Redis 7 containers passed health checks. Applied both SQL migrations to fresh databases and verified repeat migration is a no-op. The native Prisma engine host returned HTTP 403, so the project uses bundled Prisma Client generation and a PostgreSQL migration runner.
- Ran npm run generate, npm run migrate and npm test. Strict TypeScript compilation succeeded. The first suite passed 8 tests, the SSE and support extension passed 9, and the expanded suite passed 12. Tests used real services, including competing transactions and BullMQ consumers.
- Verified GET /ready, /docs and /docs/swagger-ui-init.js from the running API.

## Measured load

Local Node 24 API and worker, two shared CPUs, 100 moving riders with two slots each, 10 colocated restaurants, 100 customers. The driver signs webhooks and moves through all order states. These figures cover this synthetic workload only.

| npm run simulate -- --eval --audit | Isolated run |
|---|---:|
| HTTP requests including polling and pings | 15,920 |
| Created / assigned / delivered | 300 / 300 / 300 |
| First creation to last creation | 113.66 s |
| First creation to last assignment | 116.37 s |
| READY history to offer creation p95 | 998 ms |
| READY request to accept response p50 / p95 / max | 1,304 / 3,457 / 7,464 ms |
| Elapsed including deliveries and polling drain | 123.586 s |
| Delivered throughput over full run | 2.43 orders/s |
| Request errors / duplicate assignments / capacity violations | 0 / 0 / 0 |
| SQL peak concurrent load / unreleased | 2 / 0 |

The first attempt overlapped two Docker dependency installs and timed out under contention. It delivered 250 of 300 in 150.833 s with 194 errors and a 27,961 ms p95. Client accounting flagged three possible overloads after timeouts. The SQL audit showed 255 assignments, zero duplicate assignments, zero overloads and three unreleased assignments. The isolated run used a fresh database and Redis logical DB after the builds stopped. Provision CPU and I/O headroom and avoid builds on the serving host.

## Remaining verification

The first multi-stage Docker build exhausted the workspace disk with the VFS driver. A smaller build uses one dependency installation and prunes development dependencies. No Gemini API key was supplied. The deterministic support path is tested. External Gemini invocation remains unverified.

## Additional checks

- Default 200-order burst on the same two CPUs completed 200 deliveries over 64.622 s from 4,431 requests at 3.09 deliveries/s. No errors, duplicates, capacity violations or remaining allocations were observed. The heavier arrival rate caused queueing. READY-to-offer p95 was 2.285 s by PostgreSQL timestamps. End-to-end READY request to rider acceptance took 14.883 s at p50 and 21.806 s at p95, with a 24.256 s maximum. Provision additional capacity for that burst rate.
- Real-clock HTTP test, with no deadline manipulation, observed the first offer in 401 ms and the next rider's offer 30.861 s later. The old rider received 409 and the position was absent after 61 seconds.
- The smaller Docker image built locally. The Cloud VFS driver copied the image for each container and exhausted local space during full Compose creation. Local load tests used host Node processes with PostgreSQL and Redis in Docker.
- [Initial GitHub Actions run](https://github.com/yashambodekar/tomato-live/actions/runs/52002472495) passed installation, generation, migration, Jest and Docker build. [PR 1](https://github.com/yashambodekar/tomato-live/pull/1) is open for review. Main remains at c28c6cd.
- [Isolated GitHub Actions run on 853e599](https://github.com/yashambodekar/tomato-live/actions/runs/52002838989) passed both jobs. The full Docker Compose deployment passed readiness and OpenAPI checks. Its 100-rider simulator delivered 200/200 in 38.643 s with 6,921 requests, 5.18 deliveries/s, READY-to-accept p50 473 ms, p95 808 ms, max 866 ms. There were zero errors, duplicates, over-capacity or unreleased assignments and SQL peak load was two. CI removes its temporary deployment after the test.

## Public deployment

[Render](https://tomato-live-mqtk.onrender.com/docs) deployed commit a22435d on a free Singapore web service with free PostgreSQL 16 and Key Value. The later test and documentation commits leave the deployed application logic unchanged. The evaluator is enabled. Free database expiry is 26 January 2027 at 16:24 UTC.

The [public smoke test](https://github.com/yashambodekar/tomato-live/actions/runs/52137518844) passed against Render from GitHub Actions. It checked readiness and docs, order idempotency, unpaid acceptance, signature and replay handling, dispatch and duplicate acceptance, SSE movement and ETA changes, pickup, deterministic support and delivery. The 200 and 300 order measurements above are separate local and CI tests. Render throughput has not been measured.

The Cloud network rejected direct requests to the public host. Render logs showed both processes started. One local run on a reused test database timed out in the worker retry test. All 12 passed after migration on a fresh database and separate Redis logical DB.
