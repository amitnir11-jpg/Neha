-- Atomic and bounded retry of the failed DDL-only migration.
BEGIN;
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '45s';

-- Bounded, dealer-scoped permanent bin cleanup. This new migration does not
-- change the existing retired-dealer/user-access protection functions.
CREATE OR REPLACE FUNCTION daksh_prepare_permanent_bin_cleanup(dealer text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE code text := upper(btrim(dealer)); t text; found boolean;
BEGIN
 IF code IS NULL OR code='' OR current_setting('app.dealer_cleanup_code', true) IS DISTINCT FROM code
    OR NOT EXISTS(SELECT 1 FROM dealers d WHERE d."dealerCode"=code AND d."cleanupStatus"='DELETING') THEN
   RAISE EXCEPTION 'Permanent bin cleanup requires the locked dealer scope' USING ERRCODE='23514';
 END IF;
 -- Caller already holds FOR UPDATE on this dealer. All reference tables are
 -- verified before the first bin is deleted, including legacy JSON scope.
 FOREACH t IN ARRAY ARRAY['inventories','scans','dealer_stock_master','part_bin_locations',
  'audit_count_events','bintransferhistories','binlabelprintlogs','offlinequeues',
  'masterparts','failedscans'] LOOP
   EXECUTE format($query$SELECT EXISTS(SELECT 1 FROM %I r WHERE upper(COALESCE(r."dealerCode",r.data->>'dealerCode',''))=$1)$query$,t) INTO found USING code;
   IF found THEN RAISE EXCEPTION 'Dealer bin cleanup blocked: references remain in %',t USING ERRCODE='23503'; END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM local_part_entries l WHERE upper(l."dealerCode")=code) THEN
   RAISE EXCEPTION 'Dealer bin cleanup blocked: local stock entries remain' USING ERRCODE='23503';
 END IF;
 PERFORM set_config('app.dealer_bin_cleanup_verified',code,true);
END $$;

CREATE OR REPLACE FUNCTION daksh_guard_bin_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dealer text; code text;
BEGIN
 -- The privileged cleanup transaction has already removed and checked every
 -- dependent row in this dealer scope. Do not repeat scans of other dealers
 -- for every bin. Foreign keys and the normal identity guard remain enabled.
 IF TG_OP='DELETE'
   AND current_setting('app.dealer_cleanup_code', true)=upper(btrim(OLD."dealerCode"))
   AND current_setting('app.dealer_bin_cleanup_verified', true)=upper(btrim(OLD."dealerCode"))
   AND EXISTS(SELECT 1 FROM dealers d WHERE d."dealerCode"=upper(btrim(OLD."dealerCode")) AND d."cleanupStatus"='DELETING')
 THEN RETURN OLD; END IF;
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

-- These later-added tables also have to respect dealer retirement/cleanup.
CREATE OR REPLACE TRIGGER dealer_cleanup_write_guard BEFORE INSERT OR UPDATE OR DELETE ON audit_count_events
 FOR EACH ROW EXECUTE FUNCTION guard_dealer_cleanup_writes();
CREATE OR REPLACE TRIGGER dealer_cleanup_write_guard BEFORE INSERT OR UPDATE OR DELETE ON excel_stock_upload_batches
 FOR EACH ROW EXECUTE FUNCTION guard_dealer_cleanup_writes();

COMMIT;
