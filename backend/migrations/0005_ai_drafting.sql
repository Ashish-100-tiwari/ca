-- Phase 4: the AI drafting service.
--
-- Phase 0 called an LLM at send time: the model produced the body and the workflow mailed
-- whatever came back. Phase 3 deliberately went the other way and mailed deterministic
-- templates, for the reason written at the top of src/schedule/templates.ts — "a reminder that
-- is late is a reminder that failed", so a third party's rate limiter must never sit on the
-- critical path of a GST filing reminder.
--
-- This migration is what lets both be true at once. Drafting becomes a *separate pass* over
-- rows that are already queued and already sendable:
--
--   npm run schedule   decides, and queues the template body with draft_status = 'pending'
--                      and a short hold (deferred_until) so the queue leaves it alone
--   npm run draft      replaces the body with the model's, clears the hold
--   npm run email      sends whatever is there
--
-- The consequence is the property the whole phase rests on: **the model can only improve a
-- message that was going out anyway.** If the drafting pass never runs, is rate-limited,
-- times out, returns rubbish that fails the guards, or the provider is down, the hold expires
-- and the template goes out on time. Nothing about a firm's reminders depends on an LLM being
-- reachable, which is also what makes "nothing may be purchased" survivable: a firm with no
-- key at all gets Phase 3's behaviour exactly.
--
-- Columns, each because of a specific question somebody will ask later:
--
--  * draft_status — where this row is in that pipeline. Nullable, and NULL is the common case:
--    a partner escalation is internal and factual and no model touches it.
--  * draft_kind / draft_input — the *facts* the message was built from, as validated jsonb.
--    Stored rather than re-derived because the drafting pass runs minutes later in a different
--    process, and because the prompt and the fallback template must be built from one input:
--    if they were derived separately they could disagree about a due date, and then the
--    fallback would say something the model was never told.
--  * prompt_version — stamped at enqueue for every AI-eligible message, whether the model ran
--    or not. This is the plan's "so you can explain later why a given email read the way it
--    did": the version identifies the code that produced both the prompt and the template.
--  * ai_model — which model actually wrote it. NULL means the words are ours.
--  * drafted_at — when. Paired with draft_status = 'drafted' by a CHECK below.
--
-- 'expired' is not an error state and is worth understanding: the body update at the end of a
-- drafting pass is conditional on the row not having been sent while the model was thinking.
-- If the email pass got there first, the client already has the template and the draft is
-- discarded. That race is expected — it is the hold expiring under load — and recording it as
-- its own outcome is how the report can distinguish "the model was too slow" from "the model
-- was wrong", which are fixed by different things.

ALTER TABLE messages
  ADD COLUMN draft_status   text,
  ADD COLUMN draft_kind     text,
  ADD COLUMN draft_input    jsonb,
  ADD COLUMN prompt_version text,
  ADD COLUMN ai_model       text,
  ADD COLUMN drafted_at     timestamptz;

ALTER TABLE messages
  ADD CONSTRAINT messages_draft_status_check
    CHECK (draft_status IS NULL OR draft_status IN
      ('pending', 'drafting', 'drafted', 'skipped', 'failed', 'expired'));

-- One-way, and not an accident. A draft *state* without the facts behind it would be
-- unrenderable and unexplainable, so draft_status implies draft_kind. The converse is allowed,
-- because it is the common case for a firm that has not switched the AI on: the wording still
-- has a provenance worth recording — this kind of message, this version of the template — and
-- stamping it costs nothing, while enrolling the row in a pipeline that will never run would
-- mean holding every reminder back for a model that is not there.
ALTER TABLE messages
  ADD CONSTRAINT messages_draft_pair
    CHECK (draft_status IS NULL OR draft_kind IS NOT NULL);

ALTER TABLE messages
  ADD CONSTRAINT messages_draft_input_is_object
    CHECK (draft_input IS NULL OR jsonb_typeof(draft_input) = 'object');

-- IS NOT DISTINCT FROM, not `=`. With `=` the left side is NULL for every row that has no
-- draft_status, a NULL CHECK counts as satisfied, and the constraint would quietly permit a
-- drafted_at on a row nothing ever drafted.
ALTER TABLE messages
  ADD CONSTRAINT messages_drafted_pair
    CHECK ((draft_status IS NOT DISTINCT FROM 'drafted') = (drafted_at IS NOT NULL));

ALTER TABLE messages
  ADD CONSTRAINT messages_ai_model_needs_draft
    CHECK (ai_model IS NULL OR draft_status IS NOT NULL);

COMMENT ON COLUMN messages.draft_status IS
  'Where this row is in the drafting pipeline: pending, drafting, drafted, skipped (a guard '
  'rejected the output or the AI cap was reached), failed (the provider refused), expired '
  '(the message was sent before the draft came back). NULL = no model was ever involved.';
COMMENT ON COLUMN messages.draft_input IS
  'The validated facts this message was built from. One input feeds both the prompt and the '
  'fallback template, so the two can never disagree about a due date or an amount.';
COMMENT ON COLUMN messages.prompt_version IS
  'Version of the prompt/template pair that produced this message. Stamped at enqueue, so it '
  'is present even when the model never ran.';

-- --------------------------------------------------- a status for "a human must see this first"
--
-- Nine of the ten ported message types are ones the firm has already decided to send: a
-- reminder, a follow-up, a thank-you. The tenth is not. A support reply answers a client's
-- question about *their* GST or ITR position, and a wrong answer there is professional advice
-- given negligently in the firm's name — a different kind of mistake from a badly worded
-- reminder, and not one an output guard can catch, because a fluent invented answer passes
-- every syntactic check there is.
--
-- So support replies are stored as 'draft': recorded, threaded, drafted by the model, and not
-- sendable until a CA approves them (POST /v1/messages/:id/approve). Phase 5's dashboard turns
-- that into a screen; the status has to exist first, and it has to exist *here* rather than as
-- a flag, because the send queue's predicate is `status = 'queued'` and the safest possible
-- expression of "not sendable" is "not in the state the queue looks for".
--
-- Dropped by its exact name and without IF EXISTS, as in 0004: if the name is ever wrong this
-- migration must fail here rather than leave the old CHECK in place and have the first draft
-- insert fail in production instead.
ALTER TABLE messages DROP CONSTRAINT messages_status_check;
ALTER TABLE messages ADD CONSTRAINT messages_status_check
  CHECK (status IN ('queued', 'sent', 'failed', 'received', 'skipped', 'archived', 'draft'));

-- The pending-draft scan. Partial and tiny: it indexes the few rows currently mid-pipeline
-- rather than every message the firm has ever sent. 'drafting' is in the predicate as well as
-- 'pending' so that recovering a row abandoned by a killed pass is an index lookup too.
CREATE INDEX messages_draft_pending_idx ON messages (tenant_id, created_at)
  WHERE draft_status IN ('pending', 'drafting');

-- ------------------------------------------------------------------ the per-tenant AI cap
--
-- Default 200, below tenants.daily_send_cap (300) on purpose, and the asymmetry is the point:
-- exceeding the send cap would mean mail not going out, while exceeding the AI cap means mail
-- going out in our own words. One is a failure and the other is a downgrade, so the cheaper
-- resource gets the tighter bound.
--
-- It is a rate limit and a cost limit at once. Inference is billed per token by every hosted
-- provider and given away only up to a point by the free tiers, so an unbounded drafting pass
-- is a firm's bill or a firm's rate limit — and the runaway case is not hypothetical, it is one
-- badly imported CSV that queues four thousand reminders.
ALTER TABLE tenants
  ADD COLUMN daily_ai_cap integer NOT NULL DEFAULT 200 CHECK (daily_ai_cap >= 0);

COMMENT ON COLUMN tenants.daily_ai_cap IS
  'Model calls per tenant per day. Reaching it is not an error: the message goes out with its '
  'template body and draft_status = skipped.';

-- ------------------------------------------------------------------ ai_usage
--
-- Deliberately the same shape as send_quota, down to the reservation statement in
-- src/ai/usage.ts, because it is the same problem: a counter read and then acted on is two
-- statements with a gap in the middle, and two workers in that gap both believe there is
-- budget left. `INSERT ... ON CONFLICT DO UPDATE ... WHERE calls < cap RETURNING` is one
-- statement that either takes a call or returns nothing.
--
-- Why not count drafted rows in `messages` instead: a message can consume more than one call
-- (a new lead's reply is drafted *and* classified), a refused call consumes none, and neither
-- fact is visible in the row afterwards.
CREATE TABLE ai_usage (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- the date in the *tenant's* timezone, like send_quota.send_date; see todayInTimezone()
  usage_date  date NOT NULL,
  calls       integer NOT NULL DEFAULT 0 CHECK (calls >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, usage_date)
);

COMMENT ON TABLE ai_usage IS
  'Atomic per-tenant daily model-call reservations. A call is reserved before the request '
  'leaves and refunded only when the provider provably did no work — see src/ai/usage.ts.';

CREATE TRIGGER ai_usage_updated_at BEFORE UPDATE ON ai_usage
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------------ RLS
-- Same shape as 0002 and 0004. This table holds no client data, which is exactly the reason
-- it is tempting to skip — and skipping is how one firm's drafting pass spends another firm's
-- budget.

DO $$
DECLARE
  t text;
  tables text[] := ARRAY['ai_usage'];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL USING (tenant_id = app_current_tenant()) '
      'WITH CHECK (tenant_id = app_current_tenant())',
      t || '_tenant_isolation', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ca_app, ca_admin', t);
  END LOOP;
END
$$;
