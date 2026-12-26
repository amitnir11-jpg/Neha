-- Keep cleanup protection scoped to the dealer whose access is changing.
-- Shared user rows may legitimately retain access to other dealers while one
-- dealer is being retired; an unordered LIMIT 1 over all locked dealers made
-- those unrelated assignments block the selected cleanup.
BEGIN;
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '45s';

CREATE OR REPLACE FUNCTION dealer_cleanup_user_has_code(user_row JSONB, requested_code TEXT)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT upper(COALESCE(user_row->>'dealerCode', '')) = upper(requested_code)
  OR upper(COALESCE(user_row->'data'->>'dealerCode', '')) = upper(requested_code)
  OR upper(COALESCE(user_row->>'activeDealerId', '')) = upper(requested_code)
  OR upper(COALESCE(user_row->'data'->>'activeDealerId', '')) = upper(requested_code)
  OR dealer_cleanup_json_access_has(user_row, upper(requested_code));
$$;

CREATE OR REPLACE FUNCTION guard_dealer_cleanup_writes()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  row_json JSONB;
  old_json JSONB;
  row_dealer_code TEXT;
  locked_code TEXT;
  locked_status TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    row_json := to_jsonb(OLD);
  ELSE
    row_json := to_jsonb(NEW);
  END IF;
  IF TG_OP <> 'INSERT' THEN old_json := to_jsonb(OLD); END IF;

  row_dealer_code := upper(COALESCE(row_json->>'dealerCode', row_json->'data'->>'dealerCode', ''));
  IF TG_TABLE_NAME = 'userdealermappings' THEN
    row_dealer_code := upper(COALESCE(NULLIF(row_dealer_code, ''), row_json->'data'->>'dealerId', ''));
  END IF;

  -- The cleanup transaction already holds the selected dealer lock. Its
  -- dependent rows were selected by this exact dealer code, so avoid another
  -- dealer lookup and row lock for every authorized delete.
  IF TG_OP = 'DELETE'
    AND row_dealer_code <> ''
    AND current_setting('app.dealer_cleanup_code', true) = row_dealer_code THEN
    RETURN OLD;
  END IF;

  -- For users, dealer membership is checked as a delta below. A retained
  -- primary dealer assignment must not block an unrelated edit to a shared
  -- user during another dealer's cleanup.
  IF row_dealer_code <> '' AND TG_TABLE_NAME <> 'users' THEN
    IF EXISTS (SELECT 1 FROM deleteddealers d WHERE d."targetDealerCode" = row_dealer_code)
      AND NOT (TG_OP = 'DELETE' AND current_setting('app.dealer_cleanup_code', true) = row_dealer_code) THEN
      RAISE EXCEPTION 'Dealer % has been permanently deleted; delayed sync is blocked', row_dealer_code
        USING ERRCODE = '23514';
    END IF;
    SELECT d."cleanupStatus" INTO locked_status
      FROM dealers d
      WHERE upper(d."dealerCode") = row_dealer_code
      FOR SHARE;
    IF locked_status = 'DELETING'
      AND NOT (TG_OP = 'DELETE' AND current_setting('app.dealer_cleanup_code', true) = row_dealer_code) THEN
      RAISE EXCEPTION 'Dealer % is locked for permanent cleanup', row_dealer_code
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'users' AND TG_OP <> 'DELETE' THEN
    -- Only reject membership newly introduced by this write. Existing access
    -- to any other locked dealer is not part of this operation and cannot
    -- cause an unordered dealer 1234 vs dealer 10720 choice.
    SELECT candidate.dealer_code INTO locked_code
    FROM (
      SELECT d."targetDealerCode" AS dealer_code
      FROM deleteddealers d
      UNION ALL
      SELECT upper(d."dealerCode") AS dealer_code
      FROM dealers d
      WHERE d."cleanupStatus" = 'DELETING'
    ) candidate
    WHERE dealer_cleanup_user_has_code(row_json, candidate.dealer_code)
      AND (TG_OP = 'INSERT' OR NOT dealer_cleanup_user_has_code(old_json, candidate.dealer_code))
    LIMIT 1;
    IF locked_code IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM deleteddealers d WHERE d."targetDealerCode" = locked_code) THEN
        RAISE EXCEPTION 'Dealer % has been permanently deleted; user access is blocked', locked_code
          USING ERRCODE = '23514';
      END IF;
      RAISE EXCEPTION 'Dealer % is locked for permanent cleanup; user access is blocked', locked_code
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

-- Normal bin deletion still runs every stock, pending-reference and history
-- check in daksh_guard_bin_identity. During the transaction authorized for
-- this exact dealer's permanent cleanup, dependent records have already been
-- deleted in FK order, so repeating those full history scans per bin is both
-- redundant and the source of multi-minute cleanup time.
CREATE OR REPLACE FUNCTION daksh_guard_bin_identity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  dealer TEXT;
  code TEXT;
BEGIN
  IF TG_OP = 'DELETE'
    AND current_setting('app.dealer_cleanup_code', true) = upper(btrim(OLD."dealerCode")) THEN
    IF current_setting('app.dealer_bin_cleanup_verified', true) = upper(btrim(OLD."dealerCode"))
      AND EXISTS (
        SELECT 1 FROM dealers d
        WHERE d."dealerCode" = upper(btrim(OLD."dealerCode"))
          AND d."cleanupStatus" = 'DELETING'
      ) THEN
      RETURN OLD;
    END IF;
  END IF;

  IF TG_OP <> 'DELETE' THEN
    dealer := upper(btrim(NEW."dealerCode"));
    code := upper(btrim(NEW.data->>'binCode'));
    IF dealer IS NULL OR dealer = '' OR code IS NULL OR code = '' OR code IN ('NULL','UNDEFINED','N/A','-') THEN
      RAISE EXCEPTION 'Invalid dealer/bin identity';
    END IF;
    NEW."dealerCode" := dealer;
    NEW.data := jsonb_set(NEW.data, '{binCode}', to_jsonb(code));
  END IF;

  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (
    NEW."dealerCode" IS DISTINCT FROM OLD."dealerCode"
    OR NEW.data->>'binCode' IS DISTINCT FROM OLD.data->>'binCode'
    OR (COALESCE(NEW.data->>'active','true') = 'false' AND COALESCE(OLD.data->>'active','true') <> 'false')
    OR (NEW.data->>'isArchived' = 'true' AND COALESCE(OLD.data->>'isArchived','false') <> 'true')
  )) THEN
    dealer := OLD."dealerCode";
    code := OLD.data->>'binCode';
    IF daksh_bin_has_live_stock(dealer, code) THEN
      RAISE EXCEPTION 'Cannot delete this bin location. Inventory is currently available in this bin. Please transfer or remove all stock from this bin before deleting it.' USING ERRCODE = '23514';
    END IF;
    IF daksh_bin_has_pending_refs(dealer, code) THEN
      RAISE EXCEPTION 'Bin has pending transactions or allocations' USING ERRCODE = '23514';
    END IF;
    IF (TG_OP = 'DELETE' OR NEW.data->>'binCode' IS DISTINCT FROM OLD.data->>'binCode' OR NEW."dealerCode" IS DISTINCT FROM OLD."dealerCode")
      AND daksh_bin_has_history(dealer, code) THEN
      RAISE EXCEPTION 'Bin has historical references; archive instead of deleting or renaming' USING ERRCODE = '23503';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

COMMIT;
