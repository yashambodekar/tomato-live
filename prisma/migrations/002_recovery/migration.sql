ALTER TABLE orders ADD COLUMN search_job text;
CREATE INDEX outbox_retention ON outbox_events(sent_at) WHERE sent_at IS NOT NULL;
