-- Additive protection only. No bins or transactions are removed or renamed.
-- Existing JSON stays intact; master codes remain dealer-scoped and A2 != A02.
CREATE UNIQUE INDEX IF NOT EXISTS bins_dealer_normalized_code_key
  ON bins (upper(btrim("dealerCode")), upper(btrim(data->>'binCode')));

CREATE OR REPLACE FUNCTION daksh_bin_mentions(j jsonb, code text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
 SELECT EXISTS (
   SELECT 1 FROM jsonb_each(COALESCE(j,'{}')) e
   WHERE e.key ~* '(^bin$|^bins$|^binCode$|^binLocation$|^binLoc[123]$|^(source|dest|from|to|current|returnedTo|stockDeductedFrom)Bin$)'
   AND (CASE WHEN jsonb_typeof(e.value)='array' THEN EXISTS (
     SELECT 1 FROM jsonb_array_elements_text(e.value) a(v) WHERE upper(btrim(v))=upper(btrim(code)))
     ELSE upper(btrim(e.value#>>'{}'))=upper(btrim(code)) END)
 )
$$;

CREATE OR REPLACE FUNCTION daksh_bin_has_history(dealer text, code text) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
DECLARE t text; found boolean;
BEGIN
 FOREACH t IN ARRAY ARRAY['inventories','scans','dealer_stock_master','part_bin_locations','audit_count_events','bintransferhistories','binlabelprintlogs','offlinequeues','masterparts'] LOOP
   EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I t WHERE upper(COALESCE(to_jsonb(t)->>''dealerCode'',t.data->>''dealerCode'',''''))=upper($1) AND daksh_bin_mentions(to_jsonb(t)-''data'' || t.data,$2))',t) INTO found USING dealer,code;
   IF found THEN RETURN true; END IF;
 END LOOP;
 RETURN EXISTS(SELECT 1 FROM local_part_entries l WHERE upper(l."dealerCode")=upper(dealer) AND upper(btrim(l."binLocation"))=upper(btrim(code)));
END $$;

CREATE OR REPLACE FUNCTION daksh_bin_qty(j jsonb) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE WHEN replace(COALESCE(j->>'qty',j->>'quantity','0'),',','') ~ '^[+-]?[0-9]+([.][0-9]+)?$'
 THEN abs(replace(COALESCE(j->>'qty',j->>'quantity','0'),',','')::numeric) ELSE 0 END
$$;

CREATE OR REPLACE VIEW daksh_bin_live_balances AS
WITH records AS (
 SELECT to_jsonb(i)-'data' || i.data AS j FROM inventories i
), accepted AS (
 SELECT j, upper(COALESCE(NULLIF(j->>'scanType',''),NULLIF(j->>'movementType',''),NULLIF(j->>'type',''),'INWARD')) AS movement
 FROM records WHERE COALESCE(j->>'isDeleted','false')<>'true' AND NULLIF(j->>'deletedAt','') IS NULL
 AND COALESCE(j->>'isArchived','false')<>'true' AND NULLIF(j->>'archivedAt','') IS NULL
 AND COALESCE(j->>'isDuplicate','false')<>'true' AND COALESCE(j->>'isReversed','false')<>'true' AND NULLIF(j->>'reversedAt','') IS NULL
 AND COALESCE(j->>'isLocalPart','false')<>'true'
 AND upper(COALESCE(j->>'syncStatus','')) NOT IN ('FAILED','REJECTED','INVALID','DUPLICATE','DUPLICATE_BLOCKED')
 AND upper(COALESCE(j->>'scanStatus','')) NOT IN ('FAILED','REJECTED','INVALID','DUPLICATE','DUPLICATE_BLOCKED','REVERSED','VOIDED')
 AND upper(COALESCE(j->>'status','')) NOT IN ('FAILED','REJECTED','INVALID','DUPLICATE','DUPLICATE_BLOCKED','REVERSED','VOIDED')
 AND NOT (COALESCE(j->>'masterFound','')='false' OR COALESCE(j->>'masterMatch','')='false' OR COALESCE(j->>'isMasterMatched','')='false')
 AND EXISTS(SELECT 1 FROM audits a WHERE a."dealerCode"=j->>'dealerCode' AND a."auditId"=j->>'auditId'
   AND upper(COALESCE(a.status,'')) NOT IN ('COMPLETED','CLOSED','ARCHIVED')
   AND upper(COALESCE(a.data->>'auditStatus','')) NOT IN ('COMPLETED','CLOSED','ARCHIVED')
   AND NULLIF(a.data->>'auditClosedDate','') IS NULL)
), locations AS (
 SELECT j, movement, upper(btrim(CASE
 WHEN movement='FITTED_RETURN' THEN COALESCE(NULLIF(j->>'returnedToBin',''),NULLIF(j->>'stockDeductedFromBin',''),NULLIF(j->>'binLocation',''),j->>'bin')
 WHEN movement IN ('OUTWARD','FITTED','DAMAGE') THEN COALESCE(NULLIF(j->>'stockDeductedFromBin',''),NULLIF(j->>'sourceBin',''),NULLIF(j->>'binLocation',''),j->>'bin')
 ELSE COALESCE(NULLIF(j->>'binLocation',''),NULLIF(j->>'bin',''),j->>'currentBin') END)) AS code
 FROM accepted
)
SELECT j->>'dealerCode' AS dealer, j->>'auditId' AS audit, code,
 COALESCE(j->>'normalizedPartNumber',j->>'partNumber',j->>'part') AS part,
 sum(CASE WHEN movement IN ('INWARD','AUDIT','FITTED_RETURN') THEN daksh_bin_qty(j)
 WHEN movement IN ('OUTWARD','OUT','DAMAGE','DAMAGED') THEN -daksh_bin_qty(j)
 WHEN movement='FITTED' AND upper(COALESCE(NULLIF(j->>'status',''),j->>'fittedStatus','FITTED_PENDING')) IN ('BILLED','RETURNED_TO_BIN','RETURNED','CANCELLED') THEN -daksh_bin_qty(j)
 ELSE 0 END) AS available
FROM locations WHERE code IS NOT NULL AND code<>'' GROUP BY 1,2,3,4;

CREATE OR REPLACE FUNCTION daksh_bin_has_live_stock(dealer text, code text) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM daksh_bin_live_balances b WHERE upper(b.dealer)=upper($1) AND b.code=upper(btrim($2)) AND b.available>0)
 OR EXISTS(SELECT 1 FROM local_part_entries l WHERE upper(l."dealerCode")=upper($1) AND upper(btrim(l."binLocation"))=upper(btrim($2)) AND l.status='ACTIVE' AND l."deletedAt" IS NULL AND l.quantity>0)
$$;

CREATE OR REPLACE FUNCTION daksh_bin_has_pending_refs(dealer text, code text) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE t text; found boolean;
BEGIN
 FOREACH t IN ARRAY ARRAY['offlinequeues','failedscans'] LOOP
  EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I t WHERE upper(COALESCE(t."dealerCode",t.data->>''dealerCode'',''''))=upper($1) AND daksh_bin_mentions(to_jsonb(t)-''data'' || t.data,$2) AND upper(COALESCE(NULLIF(t.status,''''),t.data->>''status'',''PENDING'')) IN (''PENDING'',''QUEUED'',''PROCESSING'',''RETRY''))',t) INTO found USING dealer,code;
  IF found THEN RETURN true; END IF;
 END LOOP;
 RETURN false;
END $$;

CREATE OR REPLACE FUNCTION daksh_guard_bin_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dealer text; code text;
BEGIN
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
DROP TRIGGER IF EXISTS central_bin_identity_guard ON bins;
CREATE TRIGGER central_bin_identity_guard BEFORE INSERT OR UPDATE OR DELETE ON bins FOR EACH ROW EXECUTE FUNCTION daksh_guard_bin_identity();

-- Restrict primary location identities at the database layer. Legacy unresolved
-- history remains nullable, preserving the original labels without inventing bins.
CREATE OR REPLACE FUNCTION daksh_link_central_bin() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE j jsonb; prior jsonb; code text; oldcode text; target text; enabled boolean;
BEGIN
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
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['inventories','scans','part_bin_locations','audit_count_events'] LOOP
   EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS "centralBinId" text',t);
   IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname=t||'_central_bin_fk') THEN
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("centralBinId") REFERENCES bins(id) ON DELETE RESTRICT NOT VALID',t,t||'_central_bin_fk');
   END IF;
   EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I ("centralBinId")',t||'_central_bin_id_idx',t);
   EXECUTE format('DROP TRIGGER IF EXISTS central_bin_reference_guard ON %I',t);
   EXECUTE format('CREATE TRIGGER central_bin_reference_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION daksh_link_central_bin()',t);
 END LOOP;
END $$;
