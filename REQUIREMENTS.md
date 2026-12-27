# Acceptance map

| Requirement | Implementation | Evidence |
|---|---|---|
| M1 | JWT issuer, role and subject checks, Zod, consistent errors, API docs | actor, ownership, admin and input tests |
| M2 | Immutable total, per-customer key and hash, guarded order transitions, status history | parallel create, payment, lifecycle and cancellation tests |
| M3 | Redis GEO, latest position and 60-second heartbeat | nearest and stale GEO tests |
| M4 | PostgreSQL outbox, BullMQ search and expiration, locked reservations, reconciliation | duplicate jobs, race, late acceptance, lost job and capacity tests |
| M5 | Authorized SSE and ETA via Redis Pub/Sub | HTTP stream, pickup, moving and stale rider tests |
| M6 | Exact signed bytes and transactional event ledger | forged, stale, replay, wrong amount and event reuse tests |
| M7 | Scoped tools with Gemini selection or deterministic fallback | support ownership, injection, payment and offline tests |
| G1/G2 | Jest/Supertest with real PostgreSQL and Redis, HTTP load driver and SQL audit | See PROGRESS.md |
| Bonus | Compatible batching, local surge-based retry timing, distributed fixed-window limits | batching, pressure and throttling tests |

The public submission should point at the review branch until it is merged. Only the evaluation environment should mint actors or use the competition webhook secret. Public hosting and an external model call require separate provider access.
