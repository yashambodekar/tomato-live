CREATE TABLE users (
 id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
 role text NOT NULL CHECK(role IN ('customer','restaurant','rider','admin')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE restaurants (
 id text PRIMARY KEY REFERENCES users, lat double precision NOT NULL, lng double precision NOT NULL
);
CREATE TABLE riders (
 id text PRIMARY KEY REFERENCES users, capacity int NOT NULL CHECK(capacity BETWEEN 1 AND 20),
 active int NOT NULL DEFAULT 0, reserved int NOT NULL DEFAULT 0,
 CHECK(active >= 0 AND reserved >= 0 AND active + reserved <= capacity)
);
CREATE TABLE orders (
 id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
 customer_id text NOT NULL REFERENCES users, restaurant_id text NOT NULL REFERENCES restaurants,
 lat double precision NOT NULL, lng double precision NOT NULL, total int NOT NULL CHECK(total>0),
 status text NOT NULL DEFAULT 'PLACED' CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
 payment_status text NOT NULL DEFAULT 'PENDING' CHECK(payment_status IN ('PENDING','PAID')),
 dispatch_status text NOT NULL DEFAULT 'IDLE' CHECK(dispatch_status IN ('IDLE','SEARCHING','OFFERED','ASSIGNED','CLOSED')),
 rider_id text REFERENCES riders,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 status_at timestamptz NOT NULL DEFAULT now(),
 CHECK(status IN ('PLACED','CANCELLED') OR payment_status='PAID'),
 CHECK(status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX customer_orders ON orders(customer_id,created_at);
CREATE INDEX searching ON orders(dispatch_status, updated_at) WHERE dispatch_status='SEARCHING';
CREATE TABLE order_items (
 id serial PRIMARY KEY, order_id text NOT NULL REFERENCES orders, name text NOT NULL,
 quantity int NOT NULL CHECK(quantity>0), unit_price int NOT NULL CHECK(unit_price>0)
);
CREATE INDEX item_order ON order_items(order_id);
CREATE TABLE idempotency_keys (
 customer_id text NOT NULL REFERENCES users, key text NOT NULL, hash text NOT NULL,
 order_id text UNIQUE NOT NULL REFERENCES orders, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(customer_id,key)
);
CREATE TABLE order_status_history (
 id serial PRIMARY KEY, order_id text NOT NULL REFERENCES orders, status text NOT NULL,
 actor_id text NOT NULL REFERENCES users, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX history_order ON order_status_history(order_id,id);
CREATE TABLE payment_events (
 id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders, amount int NOT NULL CHECK(amount>0),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE payments (
 order_id text PRIMARY KEY REFERENCES orders, event_id text UNIQUE NOT NULL REFERENCES payment_events,
 amount int NOT NULL CHECK(amount>0), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE dispatch_offers (
 id text PRIMARY KEY DEFAULT gen_random_uuid()::text, order_id text NOT NULL REFERENCES orders,
 rider_id text NOT NULL REFERENCES riders,
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','EXPIRED','ACCEPTED','CANCELLED')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '30 seconds'),
 UNIQUE(id,order_id,rider_id)
);
CREATE UNIQUE INDEX one_open ON dispatch_offers(order_id) WHERE status='PENDING';
CREATE UNIQUE INDEX one_winner ON dispatch_offers(order_id) WHERE status='ACCEPTED';
CREATE INDEX offer_history ON dispatch_offers(order_id,created_at);
CREATE INDEX rider_inbox ON dispatch_offers(rider_id,expires_at) WHERE status='PENDING';
CREATE INDEX expiry ON dispatch_offers(expires_at) WHERE status='PENDING';
CREATE TABLE order_assignments (
 order_id text PRIMARY KEY REFERENCES orders, rider_id text NOT NULL REFERENCES riders,
 offer_id text UNIQUE NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 released_at timestamptz,
 FOREIGN KEY(offer_id,order_id,rider_id) REFERENCES dispatch_offers(id,order_id,rider_id)
);
CREATE INDEX active_routes ON order_assignments(rider_id) WHERE released_at IS NULL;
CREATE TABLE outbox_events (
 id text PRIMARY KEY DEFAULT gen_random_uuid()::text, order_id text NOT NULL REFERENCES orders,
 kind text NOT NULL CHECK(kind IN ('search','expire','notify')), offer_id text REFERENCES dispatch_offers,
 attempt int NOT NULL DEFAULT 0, due_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz
);
CREATE INDEX relay ON outbox_events(created_at) WHERE sent_at IS NULL;
