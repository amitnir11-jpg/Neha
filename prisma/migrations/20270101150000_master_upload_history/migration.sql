CREATE TABLE IF NOT EXISTS "master_upload_batches" (
  "upload_id" TEXT PRIMARY KEY,
  "file_name" TEXT NOT NULL,
  "mode" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "uploaded_by_user_id" TEXT,
  "uploaded_by_name" TEXT,
  "total_rows" INTEGER NOT NULL DEFAULT 0,
  "inserted_rows" INTEGER NOT NULL DEFAULT 0,
  "updated_rows" INTEGER NOT NULL DEFAULT 0,
  "skipped_rows" INTEGER NOT NULL DEFAULT 0,
  "failed_rows" INTEGER NOT NULL DEFAULT 0,
  "duplicate_rows" INTEGER NOT NULL DEFAULT 0,
  "final_master_count" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "master_upload_batches_created_idx"
  ON "master_upload_batches" ("created_at" DESC);

CREATE TABLE IF NOT EXISTS "master_upload_rows" (
  "id" BIGSERIAL PRIMARY KEY,
  "upload_id" TEXT NOT NULL REFERENCES "master_upload_batches"("upload_id") ON DELETE CASCADE,
  "excel_row_number" INTEGER NOT NULL,
  "part_number" TEXT NOT NULL DEFAULT '',
  "description" TEXT NOT NULL DEFAULT '',
  "product_category" TEXT NOT NULL DEFAULT '',
  "product_group" TEXT NOT NULL DEFAULT '',
  "part_sub_group" TEXT NOT NULL DEFAULT '',
  "model" TEXT NOT NULL DEFAULT '',
  "manufacturing_year" TEXT NOT NULL DEFAULT '',
  "uploaded_values" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "existing_values" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "status" TEXT NOT NULL,
  "reason" TEXT NOT NULL DEFAULT '',
  "duplicate_of_row" INTEGER,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "master_upload_rows_upload_status_row_idx"
  ON "master_upload_rows" ("upload_id", "status", "excel_row_number");
CREATE INDEX IF NOT EXISTS "master_upload_rows_part_number_idx"
  ON "master_upload_rows" ("part_number");
