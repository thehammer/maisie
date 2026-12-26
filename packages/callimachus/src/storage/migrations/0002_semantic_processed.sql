-- Track which chunks have been through the semantic extraction pass.
-- Replaces the broken last_location_uri idempotency check, which fails
-- because last_location_uri is updated on every entity upsert and no
-- longer points back to the originating chunk after the first full run.
ALTER TABLE chunks ADD COLUMN semantic_processed INTEGER NOT NULL DEFAULT 0;
