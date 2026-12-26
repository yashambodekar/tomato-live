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

Container and final branch checks in progress. The first multi-stage Docker build exhausted the workspace disk with the VFS driver. A smaller build uses one dependency installation and prunes development dependencies. No Gemini API key was supplied. The deterministic support path is tested. External Gemini invocation and public hosting are unverified.
