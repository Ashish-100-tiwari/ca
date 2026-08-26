-- Gives leads a key the importer can re-import onto.
--
-- 0001 put a partial unique index on the address for *open* leads only, which is right
-- for the product: several closed leads per address are legitimate history, and a firm
-- that loses an enquiry and wins it back later has two lost rows and one open one.
--
-- But it left the importer with nothing to match a *closed* lead on. Re-running an import
-- is the normal workflow — dry run, the firm fixes rows, run again — and each run appended
-- a fresh copy of every closed lead. Three runs of the same directory produced three
-- copies. Found by actually running it three times and counting the rows, which is the
-- only way this kind of thing gets found.
--
-- source_ref holds the firm's own Phase 0 `lead_id`. Unique per tenant when present, so
-- the importer can upsert on it. NULL for leads the product creates itself, which have no
-- identity outside the database — hence the partial index rather than a plain UNIQUE.

ALTER TABLE leads ADD COLUMN source_ref text;

CREATE UNIQUE INDEX leads_source_ref_idx ON leads (tenant_id, source_ref)
  WHERE source_ref IS NOT NULL;
