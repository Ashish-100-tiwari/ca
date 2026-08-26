# From Prototype to Backend — Phased Plan

**Asset today:** one n8n workflow, 152 nodes, 9 entry points, Google Sheets as database,
per-install configuration via `configure.sh`. Single-tenant.

**Target:** a multi-tenant SaaS for CA firms — **email-only communication, a real database from
day one, and no purchased licences anywhere in the stack.**

## Three constraints and what they change

**1. Email only.** WhatsApp and Telegram are out. This removes the biggest blocker in the
previous plan: no Meta business verification, no WABA per firm, no template approvals, no
24-hour customer-service window, no per-message fees. It also restores the original premise —
email has no template restriction, so the AI can draft **every** message freely, including cold
reminders. Node impact: delete 11 WhatsApp HTTP nodes and 6 Telegram nodes; Branch 1
(WhatsApp router) goes entirely and Branch 3 (email) becomes the primary inbound channel.

**2. Database from day one.** All 28 Google Sheets nodes go. Postgres from the first line of
backend code — no Sheets migration phase, no API quota ceiling, no PII in spreadsheets.

**3. No licences.** This one has teeth: n8n's Sustainable Use License lets you use it for your
own internal business, but restricts offering it as a service to third parties — the sanctioned
route for that is a paid Embed licence. So **n8n stays out of the production path.** It remains
your Phase 0 validation tool (running on the firm's own instance, which is permitted internal
use) and afterwards serves as the reference spec for the port. Everything you build on is
permissively licensed; see the stack audit below.

Consequence of all three together: the surviving logic is roughly 30 code nodes' worth of rules
plus 13 AI prompts, all email. That is an ordinary Node service with a queue — buildable, and
it removes the entire "strangle n8n" phase from the old plan.

**Assumptions:** one full-time developer. Timeline ranges are working weeks. Unlike the previous
plan there are no external review queues on the critical path — nothing here waits on Meta or
Google approval.

---

## The honest trade-off you are accepting

Email chasing converts worse than WhatsApp with Indian SME clients — messages sit unread in a
promotions tab where a WhatsApp reminder gets seen in minutes. You are trading effectiveness
for zero setup cost, zero approval queues and freeform AI drafting. That is a defensible v1
choice, and sending through each firm's own Gmail account (below) recovers a good part of the
gap because deliverability is excellent and replies thread naturally.

Two things follow. Deliverability and inbound reply parsing replace WhatsApp onboarding as
the hardest technical problem in the plan — budget for them properly (Phase 2). And measure
open and reply rates in Phase 0, because if document chasing by email does not actually move
clients, that is the finding that matters most, and it arrives before you have built anything.

---

## Zero-cost stack audit

| Component | Choice | Licence | Note |
|---|---|---|---|
| Runtime | Node.js + TypeScript | MIT | |
| Database | PostgreSQL, self-hosted | PostgreSQL Licence | |
| Queue / scheduler | **pg-boss** | MIT | Runs inside Postgres — no Redis, one less service |
| HTTP | Fastify | MIT | |
| ORM | Drizzle | Apache-2.0 | |
| Auth | better-auth or Lucia | MIT | Avoid hosted auth with paid seat tiers |
| Email send | Nodemailer over the firm's Gmail SMTP | MIT | No mail provider bill at all |
| Email receive | IMAP client + MIME parser | **verify before adopting** | Pin a permissive one; some popular IMAP/parsing packages are dual-licensed with a paid tier |
| AI drafting | Groq API (`llama-3.3-70b-versatile`) | pay-per-token | Not a licence; see below |
| n8n | Community Edition | Sustainable Use License | **Phase 0 only, firm-owned. Never in the production path.** |

**Be clear on the distinction you asked about.** Licences are permanently avoidable — the table
above has no purchase in it. Two things still cost money and are not licences: a VPS and domain
(a few hundred rupees a month), and LLM inference per token. Groq's free tier covers Phase 0
and much of Phase 1. Beyond that you have three options, in order of preference: pass Groq usage
through as a cost line, have each firm supply its own API key (zero cost to you, more onboarding
friction), or self-host a smaller model with Ollama (free software, but you pay for the hardware).

Verification-free Google access matters too. Gmail's read scopes are **restricted**, meaning a
public OAuth app needs an annual third-party security assessment that costs real money — so do
not build on them. Two free routes instead:

- **Default: SMTP + IMAP with a Google App Password.** No OAuth app, no verification, no
  assessment. The firm enables 2-step verification, generates an app password, pastes it into
  your dashboard. Confirm app passwords are still available for the account type you are
  targeting before committing.
- **Fallback for Workspace firms who refuse app passwords:** the firm creates an OAuth client
  in its own Google Cloud project as an *internal* app. Internal apps skip verification
  entirely. More onboarding steps, so keep it as the option, not the default.

Capacity check: Gmail sending limits are roughly 500 recipients/day on consumer accounts and
about 2,000 on Workspace. Fine for a firm with a few hundred clients; enforce a per-tenant daily
cap in code so you fail loudly instead of getting the account throttled.

---

## Phase 0 — Validate on the firm's own n8n (3–4 weeks)

No backend code yet. Trim the prototype to email-only and sell ten manual installations.

**Build**
- Strip the workflow to email: delete the 11 WhatsApp HTTP nodes, the 6 Telegram nodes, the
  WhatsApp webhook and all of Branch 1. Partner escalation alerts become emails to the partner.
- Swap the 9 Gmail nodes and the Gmail trigger for n8n's plain SMTP send and IMAP read nodes
  using an app password — no per-firm Google Cloud project, no OAuth consent screen.
- Keep Sheets for this phase only. It is the firm's own spreadsheet on their own instance, it
  costs nothing, and it is being deleted in Phase 1 regardless.
- Harden `configure.sh`: it silently requires `TELEGRAM_PARTNER_CHAT_ID` and
  `YOUR_CA_FIRM_NAME` without listing them in the setup checklist. Drop the Telegram and
  WhatsApp placeholders, add `PARTNER_EMAIL`, add `--dry-run`.
- Install runbook + a Sheet template with the 7 tabs and exact headers.
- Scope the sales pitch to **document chasing** (Branches 4 + 7) and **compliance reminders**
  (Branch 6). Lead nurture (Branch 8) stays off the sheet until Track E clears.

**Commercials.** ₹15–25k setup + ₹1–2k/month support. The firm runs its own n8n, its own
Sheet, its own Gmail — so nothing here touches the n8n licence restriction.

**Exit criteria**
- 10 paying firms installed.
- **Measured open and reply rates on document-chase emails.** This is the number that decides
  whether the rest of the plan is worth building.
- Per firm: which branch is used daily, which was never opened, what was asked for that does
  not exist.
- Median install time recorded.

---

## Phase 1 — Backend foundation (3–4 weeks)

Postgres, tenancy, credentials, API. No n8n from here on.

```
tenants(id, firm_name, timezone, plan, status, partner_email, created_at)
tenant_credentials(tenant_id, kind, ciphertext, meta, rotated_at)   -- kind: gmail_smtp|gmail_imap|ai_key
clients(id, tenant_id, client_id, name, email)
documents(id, tenant_id, client_id, compliance_type, name, status,
          attempts, last_followup_at, requested_at)
compliance_items(id, tenant_id, client_id, filing_type, period, due_date, status)
invoices(id, tenant_id, client_id, invoice_id, amount, currency, due_date,
         status, reminder_count, escalated)
leads(id, tenant_id, name, email, requirement, business_type, urgency,
      score, status, followup_date, attempts)
messages(id, tenant_id, direction, contact, subject, body, entity_ref,
         message_id, in_reply_to, thread_id, status, sent_at)   -- audit log + threading
job_runs(id, tenant_id, kind, entity_ref, stage, run_date, status)
errors(id, tenant_id, source, payload, message, occurred_at)
```

- Row-level security on `tenant_id`, enforced at the database, not only in application code.
- `UNIQUE (tenant_id, kind, entity_ref, stage, run_date)` on `job_runs`. This constraint is the
  thing that stops a retry from emailing a client the same reminder twice.
- Credential vault: envelope encryption, one data key per tenant, KMS or age-encrypted at
  minimum. App passwords are full account access — treat them as such and never log them.
- Importer to pull a Phase 0 firm's Sheet into Postgres, so those ten customers migrate without
  retyping anything.
- Internal API for each entity plus `POST /internal/errors`.

**Exit criteria:** a Phase 0 firm's data fully in Postgres; restore-from-backup rehearsed once.

---

## Phase 2 — Email engine (3–4 weeks)

The hardest phase in this plan, and the one that decides whether the product works. Get one
email out and one reply in, correctly, before automating anything.

**Send**
- Nodemailer over `smtp.gmail.com` with the tenant's app password. Because mail genuinely
  originates from the firm's own Google account, SPF and DKIM align and deliverability is
  strong — a real advantage over a shared sending pool.
- Per-tenant daily send cap, well under Gmail's limit, with a queue that defers rather than
  drops when the cap is hit.
- Store `Message-ID` on every send, and set `In-Reply-To` / `References` so follow-ups thread
  into the original request. Threading is not cosmetic here: attempt 3 of a document chase
  landing inside the original thread is materially more likely to get a reply.

**Receive**
- IMAP idle or polling per tenant, into a normalising parser: sender, body, attachments,
  `Message-ID`, `In-Reply-To`.
- Dedupe on `Message-ID` — IMAP will hand you the same message twice.
- **Loop safety:** never auto-reply to a message carrying `Auto-Submitted`, `List-*`, or a
  precedence header, and rate-limit replies per contact per hour. Two automated systems
  emailing each other is a real failure mode and it is visible to your customer's client.
- Route by sender: a known client's reply resolves against the open thread's `entity_ref`
  (which document request, which invoice); an unknown sender becomes a lead.
- **Document receipt detection** — previously WhatsApp media — now means an attachment on a
  reply inside a document-request thread. Mark that document Received.

**Exit criteria:** send and receive end to end for two tenants; a deliberate mail loop attempt
blocked; inbox placement checked on Gmail, Outlook and one Indian consumer provider.

**Status (2026-08-24): built, two of three exit criteria met.** Code in `backend/src/email/`,
migration `0004_email_engine.sql`, entry point `npm run email` (send, poll, or both, per tenant
or all). Everything above is implemented, including the parts easy to skip: the cap defers with
`deferred_until` rather than dropping, `send_attempts` is incremented inside the claim so an
ambiguous failure is never retried into a duplicate, dedupe is a partial unique index rather
than check-then-insert, and `UIDVALIDITY` is compared on every poll. `POST
/v1/messages/outbound` is the way mail is queued; plain `POST /v1/messages` records a message
that already happened and cannot produce a sendable row.

- *Send and receive end to end for two tenants* — met. `test:db` runs both halves against a
  local SMTP server and a fake mailbox, including a real TLS handshake against a verified
  certificate through the shipped transport, per-tenant isolation (one firm's broken
  credential does not touch another's), and a reply-with-attachment flipping a document to
  `received`.
- *A deliberate mail loop attempt blocked* — met. Auto-reply suppression is tested header by
  header, including our own `X-CA-Automation` marker reflected back at us, plus the
  per-contact hourly limit that catches the loop announcing nothing.
- *Inbox placement on Gmail, Outlook and an Indian consumer provider* — **open, and not
  closable from the test suite**: it needs a real Gmail app password and real recipient
  accounts. Procedure and what to look for: `backend/README.md`, "Open exit criterion: inbox
  placement". This is the one thing to do before Phase 3 goes near a pilot firm.

---

## Phase 3 — Scheduler and follow-up rules (3–4 weeks)

Port the decision logic. This is the part of the prototype with real intellectual content.

- Per-tenant timezone scheduler on pg-boss, replacing the four global cron triggers
  (9:00 / 9:30 / 10:00 / 10:30).
- Port these four code nodes to SQL plus tested functions. Each needs unit tests on its stage
  boundaries, because off-by-one days are invisible until a client is annoyed:
  - `Compute Days Until Due & Filter` → compliance 7d / 3d / 1d / due / overdue
  - `Compute Pending Docs Needing Followup` → pending, ≥3 days since last follow-up, and
    **stop at 4 attempts**. Do not re-derive these numbers: import
    `decideDocumentChase()` from `src/domain/documentChase.ts`, which Phase 1 already wrote
    and which the importer already uses. Two copies of the cap is how they end up different.
  - `Compute Leads Needing Followup` → `followup_date` reached, attempts < 4
  - `Compute Invoice Reminder Stage` → upcoming_3d / due_today / 1–7d / 8–15d / >15d
- Claim the `job_runs` row **before** dispatching, never after.
- Escalation as backend rules, all by email to `partner_email`: compliance >3 days overdue,
  document follow-up attempt ≥3, invoice >15 days overdue (also sets the escalated flag).
- Termination rules preserved: leads auto-close at 4 attempts, paid invoices stop reminders.
  **Documents gained one that Phase 0 lacked** — they stall at 4 attempts rather than being
  chased forever. That was the one real gap Phase 0's validation exposed; it is closed in
  Phase 1's data model and rule module, and Phase 3 only has to call it.

**Exit criteria:** two tenants in different timezones with correct sends; kill the process
mid-run and confirm no duplicate and no lost reminder.

**Status (2026-08-24): built, both exit criteria met.** Code in `backend/src/schedule/` (slot
table, runner, templates, CLI) and `backend/src/domain/` (the rules: `ladder.ts`, `compliance.ts`,
`invoiceReminder.ts`, `leadFollowup.ts`, `dates.ts`, plus the existing `documentChase.ts`). Entry
point `npm run schedule`, called from cron every 30 minutes alongside `npm run email` every 15.
No migration was needed — the four scan indexes and `job_runs` were already in place. 320 unit
tests and 118 integration tests pass; the write-up is `backend/README.md`, "The reminder
scheduler".

- *Two tenants in different timezones with correct sends* — met.
  `test/integration/scheduler.test.ts` runs a firm on Kiritimati (UTC+14) and one on Midway
  (UTC−11), 25 hours apart so their local dates never coincide at any hour. Each reminds on its
  own today, writes its own `run_date`, and neither firm's slot claim stands in for the other's.
- *Kill mid-run: no duplicate, no lost reminder* — met, and made structural rather than
  procedural. The scheduler queues mail instead of sending it, so the claim, the message row, the
  counter update and the settle are one transaction per entity: killed before the commit nothing
  happened, killed after the claim exists. Tested both ways (dying between entities, rolling back
  inside the transaction), plus two passes running concurrently.

**Two deviations from the above, both deliberate:**

1. **No pg-boss.** A cron-driven tick instead: each pass computes the local time per tenant,
   claims that tenant's slot for today in `job_runs`, decides, and queues. Four scans per firm
   per day did not justify a new dependency, a supervised process and its own tables, and the
   "at most once" primitive it would have provided is exactly what `job_runs` already is.
2. **Thresholds are rungs, not daily matches.** A literal port carried two bugs: `days_until_due
   < 0` matches every day, so an unfiled return emailed the client forever; and
   `days_until_due === 3` fires only if a pass ran that day, so one outage deleted the 3-day
   reminder rather than delaying it. Each rung is now sent at most once ever, and the highest
   rung *reached* is the one that fires — catch-up with no backdated burst, and permanent silence
   past the last rung. Escalation carries its own `partner_overdue` stage for the same reason:
   ">3 days overdue" first becomes true on day 4, when the client rung reached is `overdue_d3`,
   already sent on day 3 — coupled to the client send, the partner would have heard on day 7 or
   never.

Also worth recording: the templates are pure functions of a row (`src/schedule/templates.ts`) and
no LLM sits on the reminder path, which is Phase 4's job to change. A reminder that is late is a
reminder that failed, and "the model was rate-limited at 9am on the 20th" is not an acceptable
reason for a GST filing reminder not to exist.

---

## Phase 4 — AI drafting service (2–3 weeks)

Freeform drafting is available on every message now, so this phase carries more of the product's
value than it did under a template regime.

- Port the 10 single-shot chains: document request, document follow-up, compliance reminder,
  invoice reminder, lead opener, lead classification, payment thank-you.
- Port the 3 agents plus window-buffer memory into a conversation service. Key sessions by
  `{tenant_id}:{contact}` — the prototype keys by contact alone, which would leak one firm's
  conversation history into another's whenever two firms share a client email.
- Keep the model configuration as-is through the port (`llama-3.3-70b-versatile`, temperature
  0.4) so you change one thing at a time. Re-tune prompts only after reaching parity.
- Preserve the defensive JSON parsing from `Parse Lead Classification JSON` — fence stripping,
  regex object extraction, safe fallback classification.
- Keep the grounding step: build the client context summary (open compliance items, pending
  documents, unpaid invoices) from Postgres before every support reply.
- Escalating tone stays parameterised by attempt count and overdue stage, as today.
- Per-tenant AI rate limit and prompt version stamped on every stored message, so you can
  explain later why a given email read the way it did.

**Exit criteria:** side-by-side comparison against the prototype's output for each message type,
judged acceptable by a real CA.

---

## Phase 5 — Product surface (4–6 weeks)

Until now customers experienced a service. Now they get software.

- Dashboard: what is pending, what was sent, what is overdue, per client.
- Document request builder — the daily-use screen for the v1 wedge.
- **Approval queue:** any AI message touching tax substance is drafted and a CA presses send.
  Operational messages (dates, document lists, payment status) may auto-send. This split is
  what keeps professional liability off your product, and it matters more now that nothing is
  constrained by approved templates.
- Audit log from `messages`, including full sent bodies. Firms will ask for this.
- Onboarding wizard: app password, IMAP check, test send, client import from CSV.
- Billing and subscriptions, annual-first.
- Admin panel: per-tenant health, error feed, send-cap usage, support impersonation.

**Exit criteria:** a new firm goes from signup to first reminder sent with no manual step from
you; support contacts per firm per month trending down.

---

## Cross-cutting tracks

- **Track E — ICAI ethics.** Have a practising CA review Branch 8 (automated nurture of
  unconverted prospects) against the Code of Ethics on solicitation and the 2024 advertising
  guidelines. Gate: Branch 8 does not ship until this clears. Unchanged by the email decision.
- **Track C — DPDP compliance.** You are a Data Processor for each firm: DPA, breach
  notification path, retention policy, deletion on offboarding. Required before Phase 1 holds
  many firms' data centrally. Note that holding Gmail app passwords raises the stakes — a
  breach exposes mailboxes, not just your database.
- **Track D — Deliverability.** Ongoing from Phase 0: monitor bounces and spam complaints per
  tenant, keep content out of obvious spam patterns, watch for any tenant getting throttled.
- **Track O — Observability.** Structured logs, per-tenant error feed, alert on a missed
  schedule window. A silently skipped reminder day is worse than a crash, because nobody
  notices.
- **Track L — Licence hygiene.** Not a negotiation any more, just a checklist: run a licence
  scan in CI and fail the build on anything copyleft or dual-licensed with a paid tier. Verify
  the IMAP and MIME packages specifically before adopting them.

---

## Gates, measured in revenue not features

| Gate | Requirement |
|---|---|
| Start Phase 1 | 10 paying installs; one branch confirmed daily-use; email reply rates acceptable |
| Start Phase 3 | Phase 2 email engine stable for two weeks with real client traffic |
| Start Phase 5 | 25–30 paying firms; churn understood |

## Risks and kill criteria

- **Email chasing does not work.** The central risk now. If Phase 0 shows clients ignoring
  reminder emails, no amount of backend engineering fixes it — that finding should send you
  back to reconsider the channel, and it is why Phase 0 measures reply rates rather than
  installs alone.
- **App passwords become the onboarding wall.** Firms may balk at handing over what is
  effectively mailbox access, or Google may restrict the mechanism further. Mitigation: the
  internal-OAuth-client fallback, and being explicit in your DPA about what you can access.
- **A tenant's Gmail gets throttled or flagged.** One firm's bad list poisons its own sending,
  not everyone's — an accidental benefit of per-tenant sending. Enforce caps and monitor.
- **Firms pay setup fees but not subscription.** Real possibility in this market. If Phase 0
  recurring revenue is near zero, the honest read is a productised service, not SaaS.
- **Zero-licence discipline slips.** Easy to reach for a convenient package with a paid tier at
  scale. Track L's CI check is what keeps this constraint real.

## Rough shape

Phases 1–3 give you a working multi-tenant backend in roughly 3 months of engineering after
validation, with Phase 4 adding a few weeks and Phase 5 another month or so. Call it 5–6 months
to a SaaS you can sell without touching each install — faster than the WhatsApp plan, because
nothing here waits on an external approval queue.
