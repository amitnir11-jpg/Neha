CREATE OR REPLACE FUNCTION guard_dealer_cleanup_writes()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  row_json JSONB;
  row_dealer_code TEXT;
  locked_code TEXT;
  locked_status TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    row_json := to_jsonb(OLD);
  ELSE
    row_json := to_jsonb(NEW);
  END IF;
  row_dealer_code := upper(COALESCE(row_json->>'dealerCode', row_json->'data'->>'dealerCode', ''));
  IF TG_TABLE_NAME = 'userdealermappings' THEN
    row_dealer_code := upper(COALESCE(NULLIF(row_dealer_code, ''), row_json->'data'->>'dealerId', ''));
  END IF;

  IF row_dealer_code <> '' THEN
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

  IF TG_TABLE_NAME = 'users' THEN
    SELECT d."targetDealerCode" INTO locked_code
      FROM deleteddealers d
      WHERE dealer_cleanup_json_access_has(row_json, d."targetDealerCode")
      LIMIT 1;
    IF locked_code IS NOT NULL
      AND NOT (TG_OP = 'UPDATE'
        AND current_setting('app.dealer_cleanup_code', true) = locked_code
        AND NOT dealer_cleanup_json_access_has(row_json, locked_code)) THEN
      RAISE EXCEPTION 'Dealer % has been permanently deleted; user access is blocked', locked_code
        USING ERRCODE = '23514';
    END IF;
    SELECT d."dealerCode" INTO locked_code
      FROM dealers d
      WHERE d."cleanupStatus" = 'DELETING'
        AND dealer_cleanup_json_access_has(row_json, upper(d."dealerCode"))
      LIMIT 1;
    IF locked_code IS NOT NULL
      AND NOT (TG_OP = 'UPDATE'
        AND current_setting('app.dealer_cleanup_code', true) = upper(locked_code)
        AND NOT dealer_cleanup_json_access_has(row_json, upper(locked_code))) THEN
      RAISE EXCEPTION 'Dealer % is locked for permanent cleanup; user access is blocked', locked_code
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
