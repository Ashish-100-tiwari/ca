-- Phase 5: who approved it.
--
-- 0005 gave support replies `status = 'draft'` and Phase 4 gave them a route out of it, and that
-- was as far as it could go: there were no people in the schema, so "a CA reads it first" was
-- enforceable but not *recordable*. The row could prove a human had approved it and could not say
-- which human.
--
-- That gap is the whole point of the status. A support reply states a client's tax position, and
-- the reason it cannot auto-send is professional liability — which is personal. A firm asked in
-- two years' time who told a client their GSTR-3B was filed needs a name, and "somebody with a
-- dashboard login" is not an answer. So:
--
--   approved_by  the user. ON DELETE SET NULL, not CASCADE: a partner who has left the firm is
--                still the author of everything they approved, and `users.status = 'suspended'`
--                is how leaving is normally recorded. SET NULL is the last resort for a row
--                genuinely deleted, and it keeps approved_at, so the fact of approval survives
--                even if the identity does not.
--   approved_at  separate from `sent_at`, because they answer different questions and can be
--                days apart: a reply approved on Friday evening goes out in Monday's first send
--                window. It is also the only timestamp that survives a message being requeued.
--
-- The pairing CHECK is 0001's idiom (see documents.received_at, invoices.paid_at): the two
-- columns move together or not at all, so "approved by nobody at a known time" and "approved by
-- somebody at no time" are both unrepresentable rather than merely unexpected.
--
-- Deliberately NOT enforced here: that only a partner may approve. Roles are application policy
-- and they change — a firm with one partner and four seniors will ask for a senior to be allowed
-- to approve operational replies — and encoding today's answer as a CHECK on this table would
-- make that a migration. It is enforced in src/domain/approval.ts, in one place, with a test.
--
-- Also deliberately NOT here: an approvals *table*. One row per message is right while approval
-- is a single irreversible step. If rejection-with-comment or two-person sign-off arrives, that
-- becomes its own table and these columns become its cache; the plan's audit log reads `messages`
-- either way.

ALTER TABLE messages
  ADD COLUMN approved_by uuid,
  ADD COLUMN approved_at timestamptz;

ALTER TABLE messages
  ADD CONSTRAINT messages_approved_by_fkey
    FOREIGN KEY (tenant_id, approved_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL;

-- A message can be approved with the identity later erased, but never the other way round.
ALTER TABLE messages
  ADD CONSTRAINT messages_approval_pairing
    CHECK (approved_by IS NULL OR approved_at IS NOT NULL);

-- The approval queue's only query: what is waiting, oldest first. Partial, so it indexes the
-- handful of rows awaiting a human and not the firm's entire mail history.
CREATE INDEX messages_awaiting_approval_idx ON messages (tenant_id, created_at)
  WHERE status = 'draft';

COMMENT ON COLUMN messages.approved_by IS
  'The user who approved a draft reply. NULL for the nine chains that need no approval, and for '
  'a deleted user (ON DELETE SET NULL) — approved_at survives either way.';

COMMENT ON COLUMN messages.approved_at IS
  'When a human signed off. Distinct from sent_at, which can be days later, and the only '
  'approval timestamp that survives a requeue.';
