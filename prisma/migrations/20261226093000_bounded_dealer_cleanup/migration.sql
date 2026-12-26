-- No data is deleted by this migration. Normal bin deletion, renaming,
-- deactivation and archive validation remain exactly as before.
CREATE OR REPLACE FUNCTION daksh_prepare_permanent_bin_cleanup(dealer text)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE t text; found boolean; code text := upper(btrim(dealer));
BEGIN
 IF code IS NULL OR code='' OR current_setting('app.dealer_cleanup_code', true) IS DISTINCT FROM code
    OR NOT EXISTS (SELECT 1 FROM dealers d WHERE upper(d."dealerCode")=code AND d."cleanupStatus"='DELETING') THEN
   RAISE EXCEPTION 'Permanent bin cleanup requires the locked dealer scope' USING ERRCODE='23514';
 END IF;
 FOREACH t IN ARRAY ARRAY['inventories','scans','dealer_stock_master','part_bin_locations','audit_count_events',
   'bintransferhistories','binlabelprintlogs','offlinequeues','masterparts','failedscans'] LOOP
   EXECUTE format($query$SELECT EXISTS(SELECT 1 FROM %I r WHERE upper(COALESCE(r."dealerCode",r.data->>'dealerCode',''))=$1)$query$,t) INTO found USING code;
   IF found THEN RAISE EXCEPTION 'Dealer bin cleanup blocked: references remain in %',t USING ERRCODE='23503'; END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM local_part_entries l WHERE upper(l."dealerCode")=code) THEN
   RAISE EXCEPTION 'Dealer bin cleanup blocked: local stock entries remain' USING ERRCODE='23503';
 END IF;
 PERFORM set_config('app.dealer_cleanup_bins_ready', code, true);
 RETURN true;
END $$;

CREATE OR REPLACE FUNCTION daksh_guard_bin_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dealer text; code text;
BEGIN
 -- Only the confirmed permanent cleanup may use this fast path, and only
 -- after the scope-wide reference check below succeeded in this transaction.
 -- All FK constraints and the separate cleanup write guard remain enabled.
 IF TG_OP='DELETE'
    AND current_setting('app.dealer_cleanup_code', true) = upper(OLD."dealerCode")
    AND current_setting('app.dealer_cleanup_bins_ready', true) = upper(OLD."dealerCode")
    AND EXISTS(SELECT 1 FROM dealers d WHERE upper(d."dealerCode")=upper(OLD."dealerCode") AND d."cleanupStatus"='DELETING') THEN
   RETURN OLD;
 END IF;
 IF TG_OP<>'DELETE' THEN
   dealer:=upper(btrim(NEW."dealerCode")); code:=upper(btrim(NEW.data->>'binCode'));
   IF dealer IS NULL OR dealer='' OR code IS NULL OR code='' OR code IN ('NULL','UNDEFINED','N/A','-') THEN RAISE EXCEPTION 'Invalid dealer/bin identity'; END IF;
   NEW."dealerCode":=dealer;
   NEW.data:=jsonb_set(NEW.data,'{binCode}',to_jsonb(code));
 END IF;
 IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND (NEW."dealerCode" IS DISTINCT FROM OLD."dealerCode" OR NEW.data->>'binCode' IS DISTINCT FROM OLD.data->>'binCode' OR (COALESCE(NEW.data->>'active','true')='false' AND COALESCE(OLD.data->>'active','true')<>'false') OR (NEW.data->>'isArchived'='true' AND COALESCE(OLD.data->>'isArchived','false')<>'true'))) THEN
   dealer:=OLD."dealerCode"; code:=OLD.data->>'binCode';
   IF daksh_bin_has_live_stock(dealer,code) THEN RAISE EXCEPTION 'Cannot delete this bin location. Inventory is currently available in this bin. Please transfer or remove all stock from this bin before deleting it.' USING ERRCODE='23514'; END IF;
   IF daksh_bin_has_pending_refs(dealer,code) THEN RAISE EXCEPTION 'Bin has pending transactions or allocations' USING ERRCODE='23514'; END IF;
   IF (TG_OP='DELETE' OR NEW.data->>'binCode' IS DISTINCT FROM OLD.data->>'binCode' OR NEW."dealerCode" IS DISTINCT FROM OLD."dealerCode") AND daksh_bin_has_history(dealer,code) THEN RAISE EXCEPTION 'Bin has historical references; archive instead of deleting or renaming' USING ERRCODE='23503'; END IF;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION daksh_link_central_bin() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE j jsonb; prior jsonb; code text; oldcode text; target text; enabled boolean;
BEGIN
 IF TG_TABLE_NAME='inventories' AND TG_OP='UPDATE' THEN
   IF NEW."isDeleted" = true AND OLD."isDeleted" = false AND OLD."centralBinId" IS NOT NULL
      AND NEW."centralBinId" IS NOT DISTINCT FROM OLD."centralBinId"
      AND NEW."dealerCode" IS NOT DISTINCT FROM OLD."dealerCode"
      AND NEW."binLocation" IS NOT DISTINCT FROM OLD."binLocation"
      AND NEW.bin IS NOT DISTINCT FROM OLD.bin
      AND NEW.data->>'dealerCode' IS NOT DISTINCT FROM OLD.data->>'dealerCode'
      AND NEW.data->>'binLocation' IS NOT DISTINCT FROM OLD.data->>'binLocation'
      AND NEW.data->>'bin' IS NOT DISTINCT FROM OLD.data->>'bin'
      AND NEW.data->>'currentBin' IS NOT DISTINCT FROM OLD.data->>'currentBin' THEN
     RETURN NEW;
   END IF;
 END IF;
 j:=to_jsonb(NEW)-'data' || NEW.data;
 code:=upper(btrim(COALESCE(NULLIF(j->>'binLocation',''),NULLIF(j->>'bin',''),j->>'currentBin')));
 IF TG_OP='UPDATE' THEN
  prior:=to_jsonb(OLD)-'data' || OLD.data;
  oldcode:=upper(btrim(COALESCE(NULLIF(prior->>'binLocation',''),NULLIF(prior->>'bin',''),prior->>'currentBin')));
  IF code IS NOT DISTINCT FROM oldcode AND j->>'dealerCode' IS NOT DISTINCT FROM prior->>'dealerCode'
   AND NOT (COALESCE(prior->>'isDeleted','false')='true' AND COALESCE(j->>'isDeleted','false')<>'true') THEN
    SELECT b.id INTO target FROM bins b WHERE upper(b."dealerCode")=upper(j->>'dealerCode') AND upper(btrim(b.data->>'binCode'))=code;
    NEW."centralBinId":=target;
    RETURN NEW;
  END IF;
 END IF;
 IF code IS NULL OR code='' THEN NEW."centralBinId":=NULL; RETURN NEW; END IF;
 SELECT b.id, COALESCE(b.data->>'active','true')<>'false' AND COALESCE(b.data->>'isArchived','false')<>'true' INTO target,enabled
 FROM bins b WHERE upper(b."dealerCode")=upper(j->>'dealerCode') AND upper(btrim(b.data->>'binCode'))=code FOR SHARE;
 IF target IS NULL OR NOT enabled THEN RAISE EXCEPTION 'Bin % is not active in centralized Bin Master for dealer %',code,j->>'dealerCode' USING ERRCODE='23503'; END IF;
 NEW."centralBinId":=target;
 RETURN NEW;
END $$;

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
  -- All attached tables have a dealerCode column. Only serialize JSON for
  -- legacy rows missing that mirror, or users/mappings that need JSON access.
  IF TG_OP = 'DELETE' THEN
    row_dealer_code := OLD."dealerCode";
    IF row_dealer_code IS NULL OR TG_TABLE_NAME IN ('users','userdealermappings') THEN row_json := to_jsonb(OLD); END IF;
  ELSE
    row_dealer_code := NEW."dealerCode";
    IF row_dealer_code IS NULL OR TG_TABLE_NAME IN ('users','userdealermappings') THEN row_json := to_jsonb(NEW); END IF;
  END IF;
  row_dealer_code := upper(COALESCE(row_dealer_code, row_json->'data'->>'dealerCode', ''));
  IF TG_TABLE_NAME = 'userdealermappings' THEN
    row_dealer_code := upper(COALESCE(NULLIF(row_dealer_code, ''), row_json->'data'->>'dealerId', ''));
  END IF;

  IF row_dealer_code <> '' THEN
    IF EXISTS (SELECT 1 FROM deleteddealers d WHERE d."targetDealerCode" = row_dealer_code) THEN
      RAISE EXCEPTION 'Dealer % has been permanently deleted; delayed sync is blocked', row_dealer_code
        USING ERRCODE = '23514';
    END IF;
    SELECT d."cleanupStatus" INTO locked_status
      FROM dealers d WHERE upper(d."dealerCode") = row_dealer_code;
    IF locked_status = 'DELETING'
      AND NOT (TG_OP = 'DELETE' AND COALESCE(current_setting('app.dealer_cleanup_code', true), '') = row_dealer_code) THEN
      RAISE EXCEPTION 'Dealer % is locked for permanent cleanup', row_dealer_code USING ERRCODE = '23514';
    END IF;
    -- The cleanup transaction holds the dealer row lock itself. Skip another
    -- row-lock acquisition only for its exact, authorized DELETE scope.
    IF locked_status = 'DELETING' AND TG_OP = 'DELETE'
       AND COALESCE(current_setting('app.dealer_cleanup_code', true), '') = row_dealer_code THEN
      RETURN OLD;
    END IF;
    SELECT d."cleanupStatus" INTO locked_status
      FROM dealers d WHERE upper(d."dealerCode") = row_dealer_code
      FOR SHARE;
    IF locked_status = 'DELETING'
      AND NOT (TG_OP = 'DELETE' AND COALESCE(current_setting('app.dealer_cleanup_code', true), '') = row_dealer_code) THEN
      RAISE EXCEPTION 'Dealer % is locked for permanent cleanup', row_dealer_code
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- User records can belong to several dealers. Reject new assignments to a
  -- locked/deleted dealer, while permitting cleanup to remove that assignment.
  IF TG_TABLE_NAME = 'users' THEN
    SELECT d."targetDealerCode" INTO locked_code
      FROM deleteddealers d
      WHERE dealer_cleanup_json_access_has(row_json, d."targetDealerCode")
      LIMIT 1;
    IF locked_code IS NOT NULL THEN
      RAISE EXCEPTION 'Dealer % has been permanently deleted; user access is blocked', locked_code
        USING ERRCODE = '23514';
    END IF;
    SELECT d."dealerCode" INTO locked_code
      FROM dealers d
      WHERE d."cleanupStatus" = 'DELETING'
        AND dealer_cleanup_json_access_has(row_json, upper(d."dealerCode"))
      LIMIT 1;
    IF locked_code IS NOT NULL THEN
      RAISE EXCEPTION 'Dealer % is locked for permanent cleanup; user access is blocked', locked_code
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;


-- These tables were introduced after the original cleanup guard migration.
-- Give late mobile audit events and Excel upload receipts the same lock rule.
DROP TRIGGER IF EXISTS dealer_cleanup_write_guard ON audit_count_events;
CREATE TRIGGER dealer_cleanup_write_guard BEFORE INSERT OR UPDATE OR DELETE ON audit_count_events
  FOR EACH ROW EXECUTE FUNCTION guard_dealer_cleanup_writes();
DROP TRIGGER IF EXISTS dealer_cleanup_write_guard ON excel_stock_upload_batches;
CREATE TRIGGER dealer_cleanup_write_guard BEFORE INSERT OR UPDATE OR DELETE ON excel_stock_upload_batches
  FOR EACH ROW EXECUTE FUNCTION guard_dealer_cleanup_writes();
