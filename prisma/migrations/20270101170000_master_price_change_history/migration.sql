CREATE TABLE IF NOT EXISTS "master_price_change_history" (
  "id" BIGSERIAL PRIMARY KEY,
  "upload_id" TEXT NOT NULL,
  "source_file_name" TEXT NOT NULL DEFAULT '',
  "part_number" TEXT NOT NULL,
  "old_mrp" NUMERIC(18, 2),
  "new_mrp" NUMERIC(18, 2),
  "old_dlc" NUMERIC(18, 2),
  "new_dlc" NUMERIC(18, 2),
  "changed_by" TEXT NOT NULL DEFAULT '',
  "details" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "changed_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "master_price_change_history_part_changed_idx"
  ON "master_price_change_history" ("part_number", "changed_at" DESC);
CREATE INDEX IF NOT EXISTS "master_price_change_history_changed_at_idx"
  ON "master_price_change_history" ("changed_at" DESC);
CREATE INDEX IF NOT EXISTS "master_price_change_history_upload_idx"
  ON "master_price_change_history" ("upload_id");
