# Tomato Live internals

## Write path

Node serves Express in one process. A separately executable worker polls the PostgreSQL outbox every 75 ms and consumes BullMQ jobs. Both processes use a Prisma Client with a pg pool capped at 20 connections. Provision at least 40 connections per API/worker pair plus headroom for migrations and operators.

1. Order creation takes a transaction-scoped advisory lock on the customer and key. The primary key is the durable guard. The SHA-256 digest uses the parsed request in schema field order. A retry returns the same order with current state. A different payload returns 409.
2. A provider signature covers timestamp, dot, and the original bytes. The API rejects a timestamp over five minutes from server time. A row lock serializes payment with cancellation and acceptance. Unique event and payment keys prevent replay, including reuse on a different order. A successful payment leaves the restaurant responsible for acceptance.
3. READY, history, and a search event commit together. The relay claims batches with FOR UPDATE SKIP LOCKED. Each BullMQ job uses the event UUID. The relay marks sent only after publication, so a crash may redeliver. A new search event replaces the previous job ID on the order. Stale searches and terminal orders do nothing. The worker retries queue failures eight times with exponential backoff. A periodic scan recreates overdue searches and expirations after lost jobs. Sent events are cleaned up after one day.
4. Redis GEO supplies nearest-first online candidates within the configured radius. Timed-out candidates move behind untried ones and have a five-second cooldown. Ineligible or locked rider rows are skipped. Each pending offer reserves capacity until accepted, cancelled, or expired. Orders with no match retry from 250 ms up to five seconds. Local demand exceeding nearby unreserved online slots reduces that cap to two seconds. The metric counts searching orders in the same radius. It is an estimate because route compatibility can further restrict supply.

## Safety under races

Every mutation takes the order lock before any rider lock. Searches use nonblocking rider locks so different candidate orderings cannot deadlock. Acceptance checks the intended rider, obtains locks, and conditionally changes only a pending offer with expires_at greater than PostgreSQL clock_timestamp(). This uses the time after lock waits. A late request receives 409 even if the delayed job has not run. Expiration locks the same order, verifies the offer ID and deadline, releases its reservation and enqueues a new search in one commit.

Partial unique indexes permit one pending offer and one accepted offer per order. An assignment is keyed by order and references the exact offer, order and rider tuple. A database check enforces nonnegative active and reserved counts and bounds their sum by capacity. Acceptance transfers one reservation to active under lock. The first terminal transition stamps released_at and decrements active once. Cancellation also releases any pending reservation. No Redis lock participates in the assignment invariant.

For a second order, every existing reservation or active delivery must still be READY. Pickup separation is at most 750 m and drop-off separation at most 1.5 km. The estimated route visits both pickups then the nearer destination first. The added travel over the longer single route must be at most six minutes. Higher configured capacities use pairwise compatibility. ETA remains a per-order estimate.

## Location and tracking

Each ping runs a single Redis transaction with GEOADD, an ordered heartbeat index, a 60-second expiring position, and publication of a rider ID. There is no PostgreSQL position write. Candidate lookup uses GEOSEARCH followed by MGET to exclude stale positions even before the cleanup sweep. Every 15 seconds the worker removes up to 1,000 stale GEO entries atomically if their positions are still absent. At 100 riders and five-second pings, expected ingestion is 20 writes per second.

A single subscriber per API process fans invalidations out to local streams. Each refresh reads authorized current data. Streams coalesce concurrent invalidations, close on backpressure and expire with the JWT. Heartbeats refresh every ten seconds to repair missed Pub/Sub events. Reconnecting clients get a new snapshot. Intermediate positions can be skipped. Delivered orders report zero ETA. Stale and unassigned orders have no ETA or live position. Travel minutes use great-circle distance times ROAD_FACTOR divided by SPEED_KMH, rounded up, via pickup until collection. Traffic, restaurant preparation and other stops are excluded.

## Operational boundaries

Use durable Redis with no eviction and PostgreSQL backups. Monitor oldest unsent event, searching age, overdue offers, job failures, connection waits, 429s and offline riders. Scale the worker and API independently. Split GEO by overlapping service areas if a single city's candidate set outgrows Redis. Redis outages interrupt live updates and dispatch. PostgreSQL retains committed assignments. Reconnect riders to rebuild positions after loss of Redis. Recovery relies on a running worker, healthy SQL, and synchronized clocks.

Gemini receives only the support question and a closed list of functions. It selects a tool for emphasis. All facts are rendered from scoped reads. The API ignores free-form model text and model-supplied identifiers. Without a key or on provider failure the deterministic selector uses the same read functions. Delay categories are operational signals, not proof of fault. Payment pending and offline positions take precedence over speculative reasons. Restaurant and pickup delay thresholds are 20 and 30 minutes respectively. No confirmed reason yields UNKNOWN.
