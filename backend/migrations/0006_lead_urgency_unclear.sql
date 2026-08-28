-- Phase 4, follow-up: give `leads.urgency` a word for "read, and still not clear".
--
-- 0001 wrote the column as `low | medium | high`, or NULL. That was right for the two writers it
-- had — the importer, normalising whatever a firm's own spreadsheet column said, and the API —
-- and it is wrong for the third, which arrived with the tenth chain in Phase 4.
--
-- Two facts about the classifier force this:
--
--  * It cannot fail. `parseClassification` answers 'Unclear' rather than throwing, because a lead
--    is worth talking to whether or not a model could read the enquiry (see src/ai/classify.ts).
--    So 'unclear' is a real, expected answer and needs somewhere to go.
--  * NULL already means something else. `urgency IS NULL` is how the drafting pass finds the leads
--    nobody has read yet — it is the only field the classifier sets, which is what makes it a
--    reliable marker. Writing NULL for an unclear answer would leave the lead in that set for
--    ever: every pass would re-read the same enquiry, reach the same conclusion, and charge the
--    firm for it. One unreadable enquiry would quietly consume a firm's daily AI budget.
--
-- So NULL stays "nobody has read this" and 'unclear' becomes "read, and it does not say". The
-- classifier writes one of four words, the lead leaves the pending set exactly once, and a
-- dashboard can show the difference between a lead waiting to be triaged and one that needs a
-- human to read it.
--
-- Lowercase, and the vocabulary of the column rather than of the model, because the database is
-- the source of truth (README decision 4) and two writers already speak it. The model is still
-- asked for "High/Medium/Low/Unclear", as Phase 0 asked it — `normaliseUrgency` is what maps a
-- model's answer onto the column, and it is deliberately forgiving about case and about "high -
-- they mentioned a deadline".
--
-- Dropped by its exact auto-generated name and without IF EXISTS, as in 0004 and 0005: if the
-- name is ever wrong this migration must fail here rather than leave the old CHECK in place and
-- have the first classification fail in production instead.

ALTER TABLE leads DROP CONSTRAINT leads_urgency_check;
ALTER TABLE leads ADD CONSTRAINT leads_urgency_check
  CHECK (urgency IS NULL OR urgency IN ('low', 'medium', 'high', 'unclear'));

COMMENT ON COLUMN leads.urgency IS
  'low | medium | high | unclear, or NULL. NULL means nobody has read the enquiry yet and is '
  'what the drafting pass scans for; ''unclear'' means it was read and did not say. The two are '
  'not interchangeable — see 0006 and src/ai/draft.ts.';
