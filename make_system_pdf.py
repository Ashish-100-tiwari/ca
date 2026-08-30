#!/usr/bin/env python3
"""Generate CA_Firm_Automation_System.pdf — how the Phase 1-5 product works.

This documents the *current* system (backend + web), not the retired n8n
prototype that make_features_pdf.py describes. Every number, rung, cap, table
name and route in here was read out of the source, not remembered.

Run:  python3 make_system_pdf.py
"""
from pdf_engine import (
    PW, PH, ML, MR, CW, TOP, BOT,
    INK, MUTED, ACC, ACC2, RULE, TILE, WHITE, sw,
)
from pdf_rich import RichDoc

OUT = "CA_Firm_Automation_System.pdf"

d = RichDoc()

# =============================================================== cover
d.new_page(header=False)
d.rect(0, PH - 250, PW, 250, ACC)
d.rect(0, PH - 256, PW, 6, ACC2)
d.text(ML, PH - 88, "CA FIRM AUTOMATION SUITE", "F2", 7.8, (0.62, 0.78, 0.88))
d.text(ML, PH - 128, "How The System Works", "F2", 29, WHITE)
d.text(ML, PH - 162, "Architecture, data flow and full functionality of the", "F1", 11.4, (0.80, 0.87, 0.93))
d.text(ML, PH - 180, "Phase 1-5 product: Postgres, the email engine, the reminder", "F1", 11.4, (0.80, 0.87, 0.93))
d.text(ML, PH - 198, "scheduler, AI drafting and the partner dashboard.", "F1", 11.4, (0.80, 0.87, 0.93))
d.text(ML, PH - 228, "30 August 2026", "F1", 9, (0.66, 0.79, 0.89))

d.y = PH - 292
d.tiles([("17", "TABLES"), ("3", "API SCOPES"), ("3", "CRON PASSES"),
         ("10", "AI CHAINS"), ("677", "TESTS")])

d.h2("What this product is")
d.body(
    "It runs the client-facing operations of a chartered accountancy practice: collecting "
    "documents from clients, reminding them of statutory filing deadlines, chasing unpaid "
    "invoices, following up enquiries, and answering client questions. It does that over the "
    "firm's own email account, on the firm's own schedule, without anybody at the firm sending "
    "the mail by hand."
)
d.body(
    "It is two deployable pieces. A Node backend that holds the data and makes every decision, "
    "and a small server-rendered Next.js dashboard the firm's partners log in to. There is no "
    "n8n, no Google Sheet and no third-party workflow engine anywhere in the running system."
)

d.h2("The one idea the whole design turns on")
d.callout(
    "Deciding, drafting and sending are three separate passes",
    "A reminder is decided and written to the database by one process, its wording is optionally "
    "improved by a second, and it is handed to Gmail by a third. Nothing sends mail at the "
    "moment it decides to. That is why killing any pass halfway cannot duplicate a reminder or "
    "lose one, why a Gmail outage delays delivery without corrupting a decision, and why an AI "
    "model that is slow, rate-limited or absent costs the firm nothing but plainer wording."
)

d.h2("How to read this document")
d.body(
    "Sections 1 to 3 are the shape of the system: the pieces, the data, and the three passes. "
    "Sections 4 to 7 are the functionality in detail, one per subsystem. Section 8 is a single "
    "client followed end to end through every one of them, which is the fastest way to see how "
    "the parts meet. Section 9 is what it takes to run and operate, and section 10 is an honest "
    "list of what is not built and what is not yet proven."
)

# =============================================================== 1. shape
d.running = "1. The shape of the system"
d.new_page()
d.h1("The shape of the system", kicker="Section 1")

d.body(
    "Two packages in one repository. They are deployed together on one small VPS in the "
    "intended configuration, with the backend bound to loopback and only the dashboard exposed."
)

d.table(
    ["Package", "What it is", "Port"],
    [
        ["backend", "Fastify HTTP API, plus three command-line passes run from cron. Holds every "
                    "decision, every rule and the only database credentials. No build step - Node "
                    "runs the TypeScript directly by type stripping.", "3000"],
        ["web", "Next.js App Router dashboard, server-rendered. Four dependencies and no UI kit. "
                "Holds no API token; it forwards the browser's session cookie and gets exactly one "
                "firm's data back.", "4000"],
    ],
    [16, 68, 10],
)

d.h2("Multi-tenancy: one deployment, many firms")
d.body(
    "Every firm is a `tenant` row, and every piece of client data carries a `tenant_id`. One "
    "installation serves all of them. The separation between two firms' data is not enforced by "
    "the application remembering to filter - it is enforced by Postgres itself, which is the "
    "subject of section 7."
)

d.h2("The three API scopes")
d.body(
    "These are three separate Fastify plugin registrations rather than one prefix with "
    "conditionals, so a route cannot be added to the wrong one by forgetting a check. The scope "
    "a route sits in determines what proves the caller's identity."
)
d.table(
    ["Scope", "Authenticated by", "What lives there", "DB role"],
    [
        ["/internal/*", "Bearer token only", "Creating firms, creating a firm's first login, "
         "platform error logging. Operator-facing.", "ca_admin"],
        ["/v1/*", "Bearer token AND an X-Tenant-Id header", "Everything a firm's own work touches: "
         "clients, documents, compliance items, invoices, leads, messages, credentials, job runs.",
         "ca_app"],
        ["/app/*", "A session cookie, and nothing else", "The dashboard. Sign in, and the approval "
         "queue. No route here accepts a tenant id or a user id - both are read from the session.",
         "ca_app"],
    ],
    [15, 26, 45, 14],
)

d.callout(
    "Why /app accepts no tenant id",
    "In /v1 the caller states which firm it means, and we believe it, because the caller is our "
    "own infrastructure holding a token that proves it. In /app the caller states nothing at all. "
    "The tenant and the user both come out of the session row, so a logged-in staff member cannot "
    "become a partner, and a partner at one firm cannot address another firm, by editing anything "
    "they hold. An approval is recorded against the session's user for the same reason: an "
    "approval logged in a colleague's name would be worth nothing."
)

d.h2("The four seams")
d.body(
    "Four places, and only four, know about the outside world. Everything worth testing sits "
    "above them, which is what makes the test suite able to prove the interesting behaviour "
    "without a Gmail account or a model key."
)
d.bullet("`Transport` - SMTP. The only file that knows about Nodemailer.")
d.bullet("`MailboxSource` - IMAP. The only file that knows about ImapFlow. Read-only, always.")
d.bullet("`Completer` - the language model. Any OpenAI-compatible /chat/completions endpoint.")
d.bullet("The vault - the only path to a firm's stored Gmail password.")

# =============================================================== 2. data
d.running = "2. The data model"
d.new_page()
d.h1("The data model", kicker="Section 2")

d.body(
    "Seventeen tables. The hand-written SQL migrations are the source of truth; `src/db/schema.ts` "
    "is a typed mirror kept honest by `npm run check:drift`. Migrations are append-only and the "
    "runner records a checksum of each applied file, so an edited migration is a hard error rather "
    "than a silent divergence from production."
)

d.h2("The business entities")
d.table(
    ["Table", "What one row is", "Statuses"],
    [
        ["tenants", "A firm. Its timezone, its partner email, its from address, its daily send cap "
                    "(300) and daily AI cap (200).", "active, suspended"],
        ["clients", "A client of that firm. Name, email, phone, and the firm's own client "
                    "reference.", "active, inactive"],
        ["documents", "One document requested from one client - a sales register, a bank statement. "
                      "Carries the chase counters.", "pending, received, stalled, cancelled"],
        ["compliance_items", "One statutory filing with a due date: GSTR-3B, ITR, TDS, ROC.",
         "open, filed, waived"],
        ["invoices", "One invoice with an amount and a due date, plus an escalated flag.",
         "unpaid, paid, written_off"],
        ["leads", "An enquiry from someone who is not yet a client, with an AI-assigned urgency.",
         "new, qualifying, converted, lost, cold_closed"],
        ["messages", "One email, inbound or outbound. The centre of the system - every reminder, "
                     "reply and escalation is a row here.",
         "queued, sent, failed, received, skipped, archived, draft"],
    ],
    [20, 52, 28],
)

d.h2("The machinery tables")
d.table(
    ["Table", "What it is for"],
    [
        ["job_runs", "The ledger of what has already been done. The single most important table in "
                     "the system for correctness - see section 3."],
        ["send_quota", "One row per firm per day, holding the count of mail sent. The daily cap is "
                       "enforced by an atomic reservation against this row."],
        ["ai_usage", "The same shape as send_quota, for model calls. Enforces the per-firm daily AI "
                     "cap; a cap of 0 is the per-firm off switch."],
        ["users", "A person who can log in. Role is partner or staff. Email is unique "
                  "product-wide, not per firm, so the login form needs no 'which firm?' selector."],
        ["sessions", "An opaque session token, hashed at rest. The row is the truth, so a session "
                     "can be revoked instantly."],
        ["tenant_credentials", "A firm's encrypted Gmail app password or AI key. Write-only over "
                              "HTTP - nothing is ever echoed back."],
        ["tenant_data_keys", "The per-firm data key, itself stored encrypted. See section 7."],
        ["mailbox_state", "The IMAP cursor per firm: last seen UID, and the UIDVALIDITY it "
                          "belonged to."],
        ["errors", "The firm-visible error log."],
        ["schema_migrations", "Applied migrations and their checksums."],
    ],
    [22, 78],
)

d.h2("Cross-tenant foreign keys are structurally impossible")
d.body(
    "Every reference from one tenant-scoped row to another is a composite key that carries the "
    "tenant: `(tenant_id, client_id) REFERENCES clients(tenant_id, id)`. A plain "
    "`client_id REFERENCES clients(id)` would happily let firm A's document point at firm B's "
    "client, and no amount of application care prevents that."
)
d.code(
    "-- what makes a document belong to a client of the same firm, always\n"
    "FOREIGN KEY (tenant_id, client_id) REFERENCES clients (tenant_id, id)"
)

d.h2("Paired columns are enforced, not trusted")
d.body(
    "A document that is `received` must have a `received_at`, and one that is not must not have "
    "one. That is a CHECK constraint over the pair, not a convention, which is why the API has "
    "explicit routes like `POST /v1/documents/:id/received` that move both columns in one "
    "statement instead of exposing them for separate edits. The same pairing exists for invoices "
    "being paid and compliance items being filed."
)

# =============================================================== 3. passes
d.running = "3. The three passes"
d.new_page()
d.h1("The three passes, and what makes them safe", kicker="Section 3")

d.body(
    "There is no daemon and no queue library. Three commands are run from cron, in this order, "
    "and the middle one is optional."
)
d.code(
    "*/30 * * * *  npm run schedule   # decide what is due, queue the mail. Sends nothing.\n"
    "*/5  * * * *  npm run draft      # improve the wording of what is queued. Optional.\n"
    "*/15 * * * *  npm run email      # send the queue, and poll the inbox."
)
d.body(
    "Every half hour is the coarsest interval that cannot miss a slot, since the slots are thirty "
    "minutes apart. Running more often is harmless: the second pass finds the work already "
    "settled and does nothing."
)

d.callout(
    "Why not a job queue",
    "The original plan named pg-boss. The work is four scans per firm per day - about a second of "
    "compute. A queue library would have added a dependency, a supervised process to keep alive, "
    "and its own tables, to schedule that. The 'run this at most once' primitive already exists as "
    "a unique index and is already tested, so the queue would have bought nothing that was missing."
)

d.h2("job_runs: what stops a client being emailed twice")
d.body(
    "Every unit of work claims a row before it is done, and the claim is an INSERT that loses "
    "harmlessly if somebody else got there first."
)
d.code("UNIQUE (tenant_id, kind, entity_ref, stage, run_date)")
d.body(
    "The order of operations is claim, then act, then settle - where the claim is "
    "`INSERT ... ON CONFLICT DO NOTHING`. A retry, a double-scheduled worker, or a restart "
    "mid-batch loses the race and does nothing. An integration test fires eight simultaneous "
    "claims and asserts that exactly one wins, because that is the situation a retry actually "
    "produces."
)
d.body(
    "For a CA firm this is the difference between a product and an embarrassment: the same filing "
    "reminder arriving twice is the kind of thing a client mentions to their partner."
)

d.h2("One transaction per client, so a mid-run kill is harmless")
d.body(
    "Because dispatch is a database write rather than an SMTP call, the claim, the message row, "
    "the counter updates and the settle are all one transaction per entity. Killed before it "
    "commits: nothing happened, and the next pass redoes it. Killed after: the claim exists, and "
    "the next pass skips it. There is no third case, and no window in which a client's counter has "
    "moved but their email does not exist."
)
d.body(
    "The slot itself is claimed before the scan begins, so two overlapping passes cannot both work "
    "the same firm's slot. Two integration tests kill a pass both ways - once between clients, "
    "once inside the transaction - and a third runs two passes concurrently and asserts one email, "
    "one job_runs row and one counter increment."
)

d.h2("What each pass prints")
d.body(
    "Each firm and slot prints one line, and the same line is stored in `job_runs.detail`. So "
    "'what did the 9am pass do three weeks ago?' is a database query rather than a log file that "
    "has since rotated away."
)
d.kv("considered", "rows the scan looked at")
d.kv("queued", "reminders written to the outbound queue")
d.kv("escalated", "partner notifications raised")
d.kv("refused", "enqueue declined - suspended firm, role address, or the per-contact hourly limit. "
                "Recorded as skipped with the reason, never silently dropped.")
d.kv("raced", "another pass had already claimed it")
d.kv("closed", "a lead or document that reached its cap and was closed or stalled")
d.kv("quiet", "the ladder had nothing to say today")

# =============================================================== 4. scheduler
d.running = "4. The reminder scheduler"
d.new_page()
d.h1("The reminder scheduler", kicker="Section 4")

d.body(
    "This is the pass that decides what a client hears from the firm today. It queues mail and "
    "sends none."
)

d.h2("Each firm's own 9am")
d.body(
    "There are four daily slots, staggered by thirty minutes. The times are the firm's own local "
    "times, read from the tenant's timezone by Postgres, not the server's."
)
d.table(
    ["Local time", "Slot", "What it scans", "job_runs kind"],
    [
        ["09:00", "compliance", "Statutory filings with a due date approaching or passed",
         "compliance_reminder"],
        ["09:30", "documents", "Documents requested but not yet received", "document_followup"],
        ["10:00", "leads", "Open enquiries due a follow-up", "lead_followup"],
        ["10:30", "invoices", "Unpaid invoices near or past their due date", "invoice_reminder"],
    ],
    [14, 16, 50, 24],
)
d.body(
    "The staggering is deliberate and is not cosmetic. Four scans starting at the same instant "
    "would compete for the daily send quota, and the least important mail of the day - lead "
    "follow-ups - could consume the cap before the most important - a filing due today - was even "
    "queued. It also stops one client receiving four unrelated emails in the same minute."
)

d.callout(
    "Catch-up is free, but not at midnight",
    "The test is 'has the local clock passed 09:00', not 'is it 09:00'. A host that was down all "
    "morning therefore runs every missed slot on its first pass back, in priority order. But past "
    "21:00 local a missed slot is left for tomorrow rather than emailing a client at midnight - "
    "and nothing is lost by waiting, because every rule is expressed against dates and elapsed "
    "days, never against 'did we run today'."
)

d.h2("The ladder: seven emails over the life of an unfiled return, then silence")
d.body(
    "Thresholds are rungs on a ladder. Each pass picks the highest rung the day count has reached, "
    "and sends it only if that rung has never been sent - job_runs holds that ledger. A missed day "
    "is caught up on the next pass with no burst of backdated mail, and past the last rung the "
    "ladder goes permanently quiet."
)
d.table(
    ["Days vs due date", "Compliance rung", "Days vs due date", "Invoice rung"],
    [
        ["7 days before", "friendly_7d", "3 days before", "upcoming_3d"],
        ["3 days before", "reminder_3d", "due date", "due_today"],
        ["1 day before", "urgent_1d", "1 day after", "overdue_mild"],
        ["due date", "due_today", "8 days after", "overdue_moderate"],
        ["3 days after", "overdue_d3", "16 days after", "overdue_severe"],
        ["7 days after", "overdue_d7", "-", "then silence"],
        ["15 days after", "overdue_d15", "", ""],
        ["thereafter", "silence", "", ""],
    ],
    [24, 26, 24, 26],
)

d.h2("The two prototype bugs the ladder exists to fix")
d.bullet(
    "**The overdue tail was a loop, not a cadence.** The prototype's condition was "
    "`days_until_due < 0`, which matches every day, forever. A filing nobody ever files was a "
    "daily email until a human noticed. At one firm somebody notices; at ten firms it is what gets "
    "a sending account flagged."
)
d.bullet(
    "**Exact-day matching lost reminders.** `days_until_due === 3` fires only if a pass ran on that "
    "exact day. One outage and the three-day reminder is not late - it never exists at all."
)

d.h2("Documents and leads: chases that terminate")
d.table(
    ["Rule", "Documents", "Leads"],
    [
        ["Interval between attempts", "3 days, measured as elapsed time", "3 days"],
        ["Attempt cap", "4", "4"],
        ["Partner told at", "attempt 3, one before the cap", "-"],
        ["What happens at the cap", "status becomes `stalled`", "status becomes `cold_closed`"],
    ],
    [30, 38, 32],
)
d.body(
    "The prototype gave leads a termination rule and invoices one, but documents had neither: a "
    "client who never sent their sales register was emailed about it every three days, "
    "indefinitely. `stalled` is a handover rather than a failure - the chase has run out of things "
    "automation can usefully do, and a phone call is now cheaper than a fifth email. The partner "
    "is copied in at attempt 3 while there is still an attempt left to spend."
)
d.callout(
    "A subtlety worth keeping",
    "The three-day interval is elapsed time, not a calendar-day difference in the firm's timezone. "
    "For a document chased at 23:00 the two disagree, and the calendar reading would permit the "
    "next email 49 hours later - which the client experiences as two emails in two days, not the "
    "cadence they were promised. Scheduling the daily pass IS timezone-aware; the gap between two "
    "chases is a duration, and durations do not have timezones."
)

d.h2("Escalation is its own stage, and that is load-bearing")
d.body(
    "Escalations go by email to the firm's partner address: a filing more than 3 days overdue, a "
    "document chase at attempt 3, an invoice more than 15 days overdue (which also sets the "
    "invoice's escalated flag)."
)
d.body(
    "Each escalation claims its own job_runs stage, `partner_overdue`, rather than riding along "
    "with whichever client rung happened to fire the same day. That is not tidiness. 'More than "
    "three days overdue' first becomes true on day 4 - and the rung reached on day 4 is "
    "`overdue_d3`, which was already sent on day 3. Coupled to the client send, the partner would "
    "have been told on day 7, or never. There is a regression test named after exactly that case: "
    "*tells the partner on day four even though the ladder is silent that day*."
)
d.callout(
    "Partner mail deliberately carries no entity reference",
    "Threading resolves from the entity reference alone, so sharing the client's would splice an "
    "internal note into the client's own email conversation - and the client's next reminder would "
    "then go out as a reply carrying the partner's subject line."
)

d.h2("Reading a pass")
d.code(
    "npm run schedule -- --dry-run                  # decide and print, write nothing\n"
    "npm run schedule -- --tenant <uuid> --dry-run  # \"why has this firm had no reminders?\"\n"
    "npm run schedule -- --slot invoices            # force one slot, ignoring the clock\n"
    "npm run schedule -- --all-slots --limit 50"
)
d.body(
    "A scan stops at 2000 rows and says so, and that is the exit code's problem too: one firm's "
    "failure or truncation fails the process without touching any other firm's pass."
)

# =============================================================== 5. email
d.running = "5. The email engine"
d.new_page()
d.h1("The email engine", kicker="Section 5")

d.body(
    "Mail goes out through each firm's own Gmail account, using an app password held in the "
    "vault. That is the entire deliverability strategy and it is a good one: SPF and DKIM align "
    "because the mail genuinely originates from the firm's Google account, so no firm inherits a "
    "shared pool's reputation - and there is no mail-provider bill."
)

d.h2("Outbound: enqueue, claim, send, settle")
d.table(
    ["Step", "What happens"],
    [
        ["enqueue", "The scheduler writes a `messages` row with status `queued`, a freshly minted "
                    "Message-ID, the threading chain, and the facts the body was built from."],
        ["reserve", "A single atomic statement takes a slot against the firm's daily cap: "
                    "`INSERT ... ON CONFLICT DO UPDATE ... WHERE used < cap RETURNING used`. It "
                    "either takes a slot or returns nothing - correct under any concurrency."],
        ["claim", "`send_attempts` is incremented BEFORE the network call, so a row that comes back "
                  "with attempts already above zero was interrupted mid-send."],
        ["send", "Handed to the firm's Gmail over SMTP with a verified TLS certificate."],
        ["settle", "Marked `sent` with its Message-ID recorded, or `failed` with the reason."],
    ],
    [14, 86],
)

d.h2("The five things most worth knowing")
d.bullet(
    "**Threading is not cosmetic.** Every send stores its Message-ID, and a follow-up carries "
    "In-Reply-To plus the full References chain, so attempt 3 of a document chase appears inside "
    "the original conversation rather than as a fourth unrelated email. The Message-ID takes its "
    "domain from the From address, because Gmail rewrites one whose domain does not match the "
    "authenticated sender - and a rewritten id is one we stored and the world never saw, so every "
    "later reply would fail to match."
)
d.bullet(
    "**The daily cap defers, it does not drop.** A message that cannot get a slot has its hold set "
    "an hour out and is picked up unchanged, in the same thread, when there is room."
)
d.bullet(
    "**A send is never retried unless it provably did not happen.** Refundable, safe-to-retry and "
    "provably-not-delivered are one predicate with three uses. EAUTH, ECONNECTION, EDNS, EENVELOPE "
    "and EMESSAGE delivered nothing and are retried. ETIMEDOUT and ESOCKET are ambiguous and are "
    "therefore treated as sent, because a duplicate is worse than a delay."
)
d.bullet(
    "**Loop safety is checked on the way in and marked on the way out.** Nothing is auto-replied "
    "to if it carries Auto-Submitted, List-*, Precedence, a null Return-Path, "
    "X-Auto-Response-Suppress, X-Loop, or our own marker reflected back. Replies are also rate "
    "limited to 3 per contact per hour, which catches the loop that does not announce itself. "
    "Every outbound message carries `Auto-Submitted: auto-generated` so other people's systems "
    "extend us the same courtesy. A blocked message is still recorded, with the reason, because "
    "'why did nothing happen when my client replied?' has to be answerable."
)
d.bullet(
    "**Nothing is done twice.** Dedupe is a partial unique index on `(tenant_id, message_id)`, not "
    "a check-then-insert, because IMAP redelivery is normal. The message row and whatever it caused "
    "- a document marked received, a lead created - commit in one transaction, so a crash can never "
    "leave a receipt whose effect was skipped and then deduped away on the next poll."
)

d.h2("Inbound: what happens when a client replies")
d.table(
    ["Step", "What happens"],
    [
        ["poll", "IMAP, read-only, always. The cursor is an optimisation and is treated as one: "
                 "UIDVALIDITY is compared on every poll, because asking for 'everything after UID "
                 "4210' in a new generation silently skips every later message, forever, with no "
                 "error anywhere."],
        ["parse", "Raw RFC 5322 to sender, body, attachment metadata and threading ids."],
        ["route", "A pure decision: whose reply is this, and what does it mean? Resolved by "
                  "matching the References chain back to a message we sent."],
        ["act", "An attachment on a reply inside a document-request thread marks that document "
                "`received`. An unrecognised sender becomes a new lead. A question from a known "
                "client becomes a support reply for a partner to approve."],
    ],
    [14, 86],
)

d.h2("Onboarding a firm's mailbox")
d.code(
    "curl -sX PUT localhost:3000/v1/credentials/gmail_smtp \\\n"
    "  -H \"Authorization: Bearer $INTERNAL_API_TOKEN\" -H \"X-Tenant-Id: $TENANT\" \\\n"
    "  -H 'Content-Type: application/json' \\\n"
    "  -d '{\"value\":\"<16-char app password>\",\"meta\":{\"user\":\"office@sharma.example\"}}'"
)
d.body(
    "A separate gmail_imap credential is optional: the same app password authenticates both, and "
    "asking a firm to paste one secret into two fields during onboarding mostly produces one of "
    "them being wrong."
)

# =============================================================== 6. ai
d.running = "6. AI drafting"
d.new_page()
d.h1("AI drafting, and why it cannot break a reminder", kicker="Section 6")

d.body(
    "The prototype called a language model at send time: the model wrote the body and the workflow "
    "mailed whatever came back. This system deliberately went the other way and mails "
    "deterministic templates, because a reminder that is late is a reminder that failed, and a "
    "third party's rate limiter has no business on the critical path of a GST filing deadline."
)
d.body("Drafting is what lets both be true. It is a separate pass over rows that are already "
       "queued and already sendable.")
d.code(
    "npm run schedule   queues the template body, marks it pending, holds it 10 minutes\n"
    "npm run draft      replaces the body with the model's, clears the hold\n"
    "npm run email      sends whatever is there"
)

d.callout(
    "The property everything else follows from",
    "The model can only improve a message that was going out anyway. No key, no budget left, "
    "provider down, timeout, rubbish output, unreadable input, or the send simply winning the race "
    "- every one of those has the same consequence, which is that the client gets the correct "
    "template on time. Not one of them is an incident. That is what makes it affordable to be "
    "strict about the guards, to refuse to retry for long, and to bound the spend hard."
)

d.h2("The ten chains")
d.table(
    ["Chain", "What it writes"],
    [
        ["compliance_reminder", "A filing deadline reminder"],
        ["document_request", "The first ask for a document"],
        ["document_followup", "A chase for a document already asked for"],
        ["invoice_reminder", "A payment reminder"],
        ["payment_thankyou", "Acknowledgement that an invoice was paid"],
        ["lead_opener", "The first reply to a new enquiry"],
        ["lead_followup", "A nurture message to an enquiry that went quiet"],
        ["lead_reply", "A reply to something an enquirer actually asked"],
        ["support_reply", "An answer to a client's question. The only one that needs approval."],
        ["lead_classification", "Not wording at all - assigns an enquiry's urgency"],
    ],
    [26, 74],
)

d.h2("A prompt is not a control")
d.body(
    "'Never invent a due date' is in every prompt, and it lowers the rate; it does not make a "
    "guarantee. So every claim a client could act on is checked mechanically against the exact "
    "fact string the model was shown, as a subset test: the body may state fewer facts than it was "
    "given, never more."
)
d.bullet("Dates - every date in the body must appear in the facts.")
d.bullet("Amounts of money, and percentages - same rule.")
d.bullet("URLs and email addresses - same rule.")
d.bullet("Structural refusals: an email header inside the body, a preamble like 'Here is the "
         "draft:', a body too short to be an email.")
d.body(
    "A body that fails any check is discarded in favour of the template. The asymmetry is the "
    "whole argument: a false rejection costs nicer wording, while a false acceptance tells a "
    "client their GST is due on the wrong date."
)

d.h2("Three more properties worth stating")
d.bullet(
    "**The prompt and the fallback are built from one input.** The facts the message was built "
    "from are stored as JSON at enqueue time. The drafting pass runs minutes later in another "
    "process and rebuilds the prompt from those same facts, so the model is shown the same due "
    "date the client was going to be told. Derived separately they could disagree, and then the "
    "fallback would say something the model was never told."
)
d.bullet(
    "**Nothing here can unlock a send in flight.** Every terminal write requires the row to still "
    "be unsent, unclaimed and still in the drafting state before it clears the hold - because that "
    "hold column is also the send queue's lease, and clearing another worker's lease is how one "
    "reminder becomes two. A row that fails the check is recorded as `expired`, which distinguishes "
    "'the model was too slow' from 'the model was wrong'. Those are fixed by different things."
)
d.bullet(
    "**Spend is bounded per firm per day.** A model call is reserved before the request leaves and "
    "refunded only when the provider provably did no work. The default cap is 200 calls per firm "
    "per day, deliberately below the 300 send cap: exceeding the send cap means mail not going "
    "out, while exceeding this one means mail going out in our own words."
)

d.h2("Where a firm's model comes from")
d.body("Three ways, in the order the pass prefers them:")
d.bullet("The firm's own key, held in the vault - their quota, their bill, with per-firm model and "
         "endpoint overrides.")
d.bullet("The deployment's own key, shared across firms.")
d.bullet("No key at all, when the endpoint is loopback - the self-hosted-model-on-the-same-VPS case.")
d.body(
    "A firm with none of those gets the template behaviour exactly, and that is checked cheaply at "
    "enqueue time, so a firm without a model never has its mail held back waiting for one."
)

d.h2("Reading a pass")
d.code(
    "npm run draft -- --dry-run              # what would be drafted; no model call at all\n"
    "npm run draft -- --compare --limit 3    # template vs model, side by side, writes nothing\n"
    "npm run draft -- --no-classify          # work the queue only"
)
d.body(
    "A failure here deliberately does not fail the process: it means the provider refused and the "
    "template went out on time, which is the designed behaviour. Only an error that stopped the "
    "pass reaching rows at all is worth waking somebody for."
)

# =============================================================== 7. security
d.running = "7. Tenancy, secrets and logins"
d.new_page()
d.h1("Tenancy, secrets and logins", kicker="Section 7")

d.h2("Tenancy is enforced by Postgres, not by the application")
d.body(
    "Every tenant-scoped table has ROW LEVEL SECURITY enabled AND forced, with a policy comparing "
    "`tenant_id` against a per-transaction setting. Every query runs inside a helper that opens a "
    "transaction and sets that value for its duration."
)
d.body(
    "A forgotten `WHERE tenant_id = ?` therefore leaks nothing. And when the setting is absent, the "
    "comparison is against NULL, which matches no rows - it fails closed, which is the only "
    "acceptable direction for a mistake to fail in."
)
d.callout(
    "FORCE is the non-obvious half",
    "Table owners bypass their own policies by default. Deploying with the owner's credentials "
    "would therefore silently disable every policy and serve every firm's data to every firm - and "
    "nothing about that looks wrong in a log. So isolation is verified at boot and the process "
    "exits rather than serving. The cost is real and worth stating: backups and any "
    "data-backfilling migration now need a superuser, because the owner is no longer exempt."
)

d.h2("Credentials use envelope encryption, and the master key is not in the database")
d.body(
    "A master key held only in the environment wraps a per-firm data key, which is stored wrapped "
    "and encrypts that firm's Gmail app password. A stolen database dump is therefore not a stolen "
    "mailbox."
)
d.body(
    "The encryption is AES-256-GCM, and the additional authenticated data is recomputed from "
    "context and never stored - it binds each ciphertext to its firm, its credential kind and its "
    "key version. A row copied from one firm to another, or from one slot to another, fails "
    "authentication instead of decrypting into someone else's inbox. Decryption reports one uniform "
    "message for every kind of failure, because distinguishing 'wrong key' from 'tampered' is an "
    "oracle."
)
d.body(
    "Secrets in memory are wrapped in a type whose string, JSON and debug-inspect forms all return "
    "a placeholder. That is not decoration: the realistic leak is a credential landing in a log "
    "line or an error body."
)
d.callout(
    "The backup consequence",
    "A dump deliberately does not contain the master key. One file holding both the ciphertext and "
    "the key that opens it is not a backup, it is a copy of the plaintext. So the key is backed up "
    "separately, and the backup script refuses to run until you confirm you have done it."
)

d.h2("Logins")
d.table(
    ["Choice", "What it is, and why"],
    [
        ["Passwords", "scrypt from Node's own crypto - no native addon, nothing to compile. The "
                      "cost parameters are written into the stored hash and read back at verify "
                      "time, so raising the cost later does not log anybody out. Minimum length is "
                      "12, counted in code points so an emoji passphrase is not four characters."],
        ["Sessions", "Opaque: 32 random bytes, SHA-256 at rest, and the row is the truth. A signed "
                     "token carrying the role would save a database read per request and would "
                     "also mean a suspended user staying signed in until it expired, and a stolen "
                     "one being unrevocable. Twelve hours idle, thirty days absolute."],
        ["Email uniqueness", "Unique product-wide, not per firm, so the login form needs no 'which "
                             "firm?' selector - the difference between a partner signing in and a "
                             "partner ringing support. The cost is that one address cannot belong "
                             "to two firms."],
        ["Throttling", "Failed logins counted per address (10) and per source IP (60) per quarter "
                       "hour. In process - which is honest only while there is one Node process, "
                       "and moves into Postgres the day a second instance starts."],
    ],
    [22, 78],
)

d.h2("Three details in the sign-in path, each closing something")
d.bullet("The throttle is checked **before** any hashing, or a rate limiter that still hashes is a "
         "100ms-per-request amplifier pointed at our own CPU.")
d.bullet("An unknown address still runs a real scrypt against a dummy hash, so response timing "
         "does not enumerate which firms bank with us.")
d.bullet("Account status is checked **after** the password verifies, so 'this account is suspended' "
         "is only ever said to somebody who got the password right.")

d.h2("The session cookie carries the tenant as a routing hint")
d.body(
    "The cookie value is the firm's id followed by the token. That lets session validation run in "
    "an ordinary tenant-scoped transaction; the alternative - looking a token up across all firms "
    "- would put a policy-bypassing role on the hot path of every single request."
)
d.body(
    "Editing the hint widens nothing. The lookup is by token hash inside a transaction already "
    "fenced to that firm, so a real token presented with a wrong firm id matches no visible row. "
    "Sign-in is the one genuinely cross-firm read - an email address arrives with no firm attached, "
    "and finding which firm it belongs to *is* the lookup - and it is the one place that is allowed "
    "to do it."
)

d.h2("The dashboard's own two decisions")
d.bullet(
    "**It holds no API token.** It authenticates as a person by forwarding the browser's session "
    "cookie, and gets exactly one firm's data back. If it held the internal token it could address "
    "any firm, and one template-injection bug in a page would be a cross-tenant read."
)
d.bullet(
    "**Auth is a route group, not a middleware.** The authenticated layout checks the session, so a "
    "page added underneath it cannot be unauthenticated by omission. A middleware was the obvious "
    "alternative and was rejected: on the edge runtime it can see that a cookie exists but cannot "
    "check that the session is live, so it tends to decay into a cookie-presence check that passes "
    "for a revoked session."
)

# =============================================================== 8. worked example
d.running = "8. One firm, one client, end to end"
d.new_page()
d.h1("One firm, one client, end to end", kicker="Section 8")

d.body(
    "Everything above, followed through as a single story. The firm is Sharma & Associates in "
    "Kolkata; the partner is Anita Sharma; the client is Ravi Kumar, who runs a small trading "
    "business and owes the firm a sales register, a GST filing and an invoice payment. Dates are "
    "the firm's own local dates, which is the only calendar the system uses for this firm."
)

d.h2("Day 0 - onboarding, done by the operator")
d.table(
    ["#", "Action", "Result"],
    [
        ["1", "`POST /internal/tenants` with the firm name, partner email and from address",
         "A tenant row. Timezone Asia/Kolkata, send cap 300/day, AI cap 200/day."],
        ["2", "`PUT /v1/credentials/gmail_smtp` with the firm's 16-character Gmail app password",
         "Encrypted under a per-firm data key. Returns 204 and echoes nothing back."],
        ["3", "`POST /internal/tenants/<id>/users` with Anita's email and a passphrase",
         "Her login. Role defaults to partner on this route, because a firm whose only user cannot "
         "approve anything cannot use the product."],
        ["4", "`npm run import -- --tenant <id> --dir ./exports/sharma --dry-run`",
         "Parses the firm's old spreadsheet and prints a problem list. Writes nothing."],
        ["5", "The firm fixes the spreadsheet; repeat 4 until the list is empty, then run it for "
              "real", "Ravi and 180 other clients, their documents, filings and invoices, all "
              "carried across with their existing follow-up counters intact."],
    ],
    [5, 44, 51],
)
d.callout(
    "Why the counters are carried across and not reset",
    "Importing a document chase already at attempt 3 as attempt 0 would restart the sequence and "
    "email every client on day one of the migration. The importer's judgement calls are a pure "
    "function with no database access, which is what makes those dozen decisions about real "
    "malformed spreadsheet data testable - and it matters, because this code runs once per customer "
    "and has to be right the first time."
)

d.h2("Sep 1 - the firm asks Ravi for his sales register")
d.body(
    "Anita records the request. A `documents` row is created with status `pending`, and the first "
    "ask is queued as an outbound message. At 09:30 local the documents slot claims a job_runs row, "
    "the drafting pass improves the wording ten minutes later, and the 09:45 email pass hands it to "
    "Gmail from the firm's own address."
)

d.h2("Sep 4 to Sep 13 - the chase, which terminates")
d.table(
    ["Date", "What the 09:30 pass decides", "Ravi's inbox"],
    [
        ["Sep 4", "3 days elapsed, attempt 1. Queue a chase.", "A reply inside the original thread"],
        ["Sep 7", "attempt 2", "Same thread again - not a new email"],
        ["Sep 10", "attempt 3. This is the escalation attempt.",
         "A chase, and separately Anita is emailed that this one is going nowhere"],
        ["Sep 13", "attempt 4 - the cap. Status becomes `stalled`.",
         "Nothing further, ever. A phone call is now cheaper than a fifth email."],
    ],
    [10, 45, 45],
)
d.body(
    "Anita's escalation deliberately carries no reference to the document, so her internal note "
    "cannot be spliced into Ravi's own conversation - and Ravi's next reminder cannot go out as a "
    "reply carrying her subject line."
)

d.h2("Sep 16 - Ravi replies with a PDF attached")
d.body(
    "The 15-minute email pass polls the firm's mailbox read-only, parses the message, and matches "
    "its References chain back to the document request thread. An attachment on a reply inside a "
    "request thread means the document arrived: the `documents` row moves to `received` with a "
    "timestamp, in the same statement, because those two columns are paired by a CHECK constraint."
)
d.body(
    "The inbound message row and the document's new status commit in one transaction. If the "
    "process died between them, the next poll would redo both - and if it died after, the dedupe "
    "index means the redelivered copy is ignored rather than double-counted."
)

d.h2("Sep 13 to Oct 5 - the GST filing ladder, in parallel")
d.body("Ravi's GSTR-3B is due Sep 20. The 09:00 compliance slot walks the ladder:")
d.table(
    ["Date", "Days", "Rung", "Who is emailed"],
    [
        ["Sep 13", "7 before", "friendly_7d", "Ravi"],
        ["Sep 17", "3 before", "reminder_3d", "Ravi"],
        ["Sep 19", "1 before", "urgent_1d", "Ravi"],
        ["Sep 20", "due", "due_today", "Ravi"],
        ["Sep 23", "3 after", "overdue_d3", "Ravi"],
        ["Sep 24", "4 after", "the ladder is silent today",
         "**Anita** - the escalation, on its own stage"],
        ["Sep 27", "7 after", "overdue_d7", "Ravi"],
        ["Oct 5", "15 after", "overdue_d15", "Ravi - and then silence, permanently"],
    ],
    [11, 12, 24, 53],
)
d.callout(
    "Sep 24 is the case the design exists for",
    "'More than three days overdue' first becomes true on day 4. But the rung reached on day 4 is "
    "overdue_d3, which already went out on day 3 - so if the partner's escalation rode along with "
    "the client's reminder, Anita would have been told on day 7 or not at all. Because the "
    "escalation claims its own stage, she is told on day 4, on a day when Ravi hears nothing. There "
    "is a regression test named after exactly this."
)

d.h2("Sep 25 - Ravi asks a question, and a human has to answer it")
d.body(
    "Ravi replies: *\"Do I need to file GSTR-9 as well this year? My turnover was about 1.8 crore.\"* "
    "That is not a reminder. It is a question about his own tax position, where a wrong answer is "
    "professional advice given negligently in the firm's name."
)
d.table(
    ["Step", "What happens"],
    [
        ["1. Routed", "The inbound pass matches the reply to Ravi as a known client and classifies "
                      "it as a question rather than a document or a payment."],
        ["2. Drafted", "The drafting pass answers it with the client's live compliance, document "
                       "and invoice position as grounding context, plus the last twelve turns of "
                       "the conversation."],
        ["3. Held", "The answer is stored with status `draft` - which is deliberately NOT the status "
                    "the send queue looks for. No amount of retrying the email pass will send it."],
        ["4. Queued for a human", "It appears in the dashboard's approval queue, oldest first."],
    ],
    [22, 78],
)
d.callout(
    "Why only this one chain needs approval",
    "Nine of the ten chains produce a message the firm has already decided to send - a filing "
    "reminder is a fact, not an opinion. Putting those in front of a partner would train her to "
    "click approve without reading, which is how an approval queue stops being a control. Only the "
    "chain that gives advice is held, because no output guard catches a wrong answer: a fluent "
    "invented one passes every syntactic check there is."
)

d.h2("Sep 25, 10 minutes later - Anita approves it")
d.table(
    ["#", "What Anita does", "What the system does"],
    [
        ["1", "Opens the dashboard and signs in", "The backend throttles, hashes, checks status in "
              "that order, and returns an opaque session cookie. The dashboard sets it HttpOnly, "
              "SameSite=Lax."],
        ["2", "Sees 'Awaiting approval' with one item", "Read from `/app/approvals` - which accepts "
              "no tenant id at all, because it takes the firm from her session row."],
        ["3", "Opens it and reads the draft, the client, and the conversation so far",
              "The client is resolved by parsing the entity reference and following it to a client "
              "id, so she sees Ravi's name rather than a bare email address."],
        ["4", "Edits one sentence and clicks Approve", "Status moves draft -> queued with her "
              "edited body, `approved_by` filled from her session, and the row taken out of the "
              "drafting pipeline in the same statement."],
        ["5", "-", "The next email pass sends it, in Ravi's existing thread."],
    ],
    [5, 40, 55],
)
d.body(
    "Two races are closed in that one statement. A drafting pass returning mid-approval cannot "
    "overwrite the wording Anita just signed off, because approving takes the row out of the "
    "pipeline atomically. And two partners clicking Approve at the same moment produce one queued "
    "message and one 409, because the write re-checks that the status is still `draft`."
)
d.body(
    "Had she clicked Decline instead, the row would become `skipped` with her reason recorded, and "
    "it would stay - because a partner asked later why a client never got an answer should be able "
    "to read the answer that was proposed and declined."
)

d.h2("Oct 1 to Oct 20 - the invoice, and a second escalation")
d.table(
    ["Date", "Days", "Rung", "Who is emailed"],
    [
        ["Oct 1", "3 before", "upcoming_3d", "Ravi"],
        ["Oct 4", "due", "due_today", "Ravi"],
        ["Oct 5", "1 after", "overdue_mild", "Ravi"],
        ["Oct 12", "8 after", "overdue_moderate", "Ravi"],
        ["Oct 20", "16 after", "overdue_severe", "Ravi"],
        ["Oct 20", "16 after", "escalation - more than 15 days",
         "**Anita**, and the invoice's escalated flag is set"],
    ],
    [11, 12, 26, 51],
)
d.body(
    "When Ravi pays, the invoice moves to `paid` with its timestamp and the escalated flag is "
    "cleared, in one statement. A payment acknowledgement goes out, and the ladder stops - a paid "
    "invoice reaches no further rung."
)

d.h2("What Ravi actually experienced")
d.body(
    "Over seven weeks: four emails about a document he had not sent, which then stopped rather than "
    "continuing forever; seven about a filing deadline, spaced 7-3-1-0-3-7-15 days around it, and "
    "then silence; five about an invoice; and one answer to a question he asked, written with his "
    "own live position as context and read by a partner before it reached him. All of it in three "
    "email threads rather than seventeen loose messages, and all of it from his accountant's own "
    "address."
)
d.body(
    "Over the same seven weeks Anita sent nothing by hand, and heard from the system three times: "
    "once about a document going nowhere, once about a filing four days overdue, and once about an "
    "invoice more than a fortnight late. Each of those was a case where automation had run out of "
    "useful moves and a person was the cheaper next step."
)

# =============================================================== 9. running
d.running = "9. Running and operating it"
d.new_page()
d.h1("Running and operating it", kicker="Section 9")

d.h2("Requirements")
d.bullet("**Node 22.18+**, 24 recommended. Runs the TypeScript directly by type stripping - no "
         "build step and no bundler, and the compiler settings make it impossible for the code to "
         "grow a construct that would need one.")
d.bullet("**PostgreSQL 15+.** 15 specifically, because the security migration revokes CREATE on the "
         "public schema, which needs an ownership concept introduced in 15.")
d.bullet("`psql`, `pg_dump` and `openssl` for the operational scripts.")

d.h2("First install")
d.code(
    "cd backend\n"
    "npm install\n"
    "\n"
    "# Creates the roles, the database, .env with generated secrets, applies the\n"
    "# migrations and verifies isolation. Needs a superuser connection:\n"
    "sudo -u postgres ./scripts/bootstrap.sh\n"
    "\n"
    "npm run serve\n"
    "curl -s localhost:3000/health"
)
d.callout(
    "The one line with no second chance",
    "bootstrap.sh prints the master key at the end. Back it up somewhere that is not this machine. "
    "It is not in the database and it is not in any backup, by design - and regenerating it over a "
    "populated vault orphans every stored credential, which is why the script refuses to run twice."
)

d.h2("Every command")
d.table(
    ["Command", "What it does"],
    [
        ["npm run serve", "The API."],
        ["npm run schedule", "One scheduling pass. Decides and queues; sends nothing."],
        ["npm run draft", "One drafting pass. The only optional one."],
        ["npm run email", "One email pass: drain the outbound queue, poll every inbox."],
        ["npm run migrate", "Applies migrations. `--dry-run` to see what would run."],
        ["npm run import", "Old spreadsheet to Postgres. Always dry-run first."],
        ["npm test", "Unit tests. No database needed."],
        ["npm run test:db", "Integration tests. Needs a real Postgres."],
        ["npm run typecheck", "There is no build; this is the whole compile step."],
        ["npm run check:drift", "Compares the typed schema against the live database. Part of the "
                                "deploy checklist."],
        ["npm run keygen", "Prints a fresh master key and API token."],
        ["./scripts/backup.sh", "Verified, checksummed dump. Run from cron."],
        ["./scripts/restore.sh", "Restores into a scratch database and checks the result."],
    ],
    [26, 74],
)

d.h2("Backups")
d.body(
    "The exit criterion for the first phase was never 'backups are configured' but 'a restore has "
    "been rehearsed once', because an untested backup is a hypothesis about a file. Two things "
    "about backups here are specific to this design:"
)
d.bullet("They must run as a superuser, not as the table owner. Forced row-level security removes "
         "the owner's exemption, and pg_dump errors out if the connected role cannot really bypass "
         "it. As the application role it would come back with the schema and no rows at all.")
d.bullet("The dump deliberately does not contain the master key, so the key needs backing up "
         "separately - and the script refuses to run until you confirm you have.")
d.body(
    "The backup script verifies its own output before reporting success, which catches the failure "
    "that actually happens: a dump truncated by a full disk, which looks like a perfectly ordinary "
    "file right up until the night you need it."
)

d.h2("The test suite, and why it is split")
d.table(
    ["Suite", "Count", "What is in it"],
    [
        ["npm test", "490", "Everything decidable without a database: the crypto, the CSV state "
                            "machine, every importer judgement call, the ladders, the slot "
                            "arithmetic, the output guards."],
        ["npm run test:db", "187", "Everything whose subject IS database behaviour: row-level "
                                   "security, forced RLS, the composite foreign keys, job-run "
                                   "claiming under concurrency, the email engine against a real "
                                   "local SMTP server, the scheduler against two firms 25 hours "
                                   "apart, and the dashboard's own scope."],
    ],
    [18, 8, 74],
)
d.body(
    "Mocking the second group would test the mock. The isolation test would still pass if the "
    "application code contained a missing WHERE clause, which is exactly what makes it worth "
    "having. The scheduler test runs two firms on Kiritimati (UTC+14) and Midway (UTC-11), chosen "
    "so their local dates never coincide at any hour: a scheduler that quietly used the server's "
    "date, or one firm's date for the other, cannot pass it by luck at 3am."
)
d.body(
    "The AI test file is mostly failures, because that is where the safety argument lives - the cap "
    "reached, a guard refusing, the provider down, the input unreadable, and the two races. Both "
    "races are provoked for real, with the competing write happening inside the fake model's own "
    "call, which is a window no test that mocked the database could open."
)

d.h2("Running it locally on this machine")
d.body(
    "There is no system Postgres installed here, so the local instance uses the embedded server "
    "that ships as a development dependency, and the backend's own .env sets a non-default port."
)
d.code(
    "# 1. the database (from backend/)\n"
    "BIN=node_modules/@embedded-postgres/linux-x64/native/bin\n"
    "printf 'devpass' > /tmp/ca-pgpw\n"
    "\"$BIN/initdb\" -D /tmp/ca-pgdata -U postgres --pwfile=/tmp/ca-pgpw \\\n"
    "  --encoding=UTF8 --locale=C.UTF-8 && rm -f /tmp/ca-pgpw\n"
    "\"$BIN/pg_ctl\" -D /tmp/ca-pgdata -l /tmp/ca-pg.log \\\n"
    "  -o \"-p 5432 -c listen_addresses=127.0.0.1\" -w start\n"
    "\n"
    "# 2. roles, database, schema\n"
    "#    (create ca_owner / ca_app / ca_admin with the passwords already in .env)\n"
    "npm run migrate\n"
    "\n"
    "# 3. the two servers\n"
    "npm run serve                      # backend on 127.0.0.1:3399 -- see note\n"
    "cd ../web && npm run dev           # dashboard on 127.0.0.1:4000"
)
d.callout(
    "Two local gotchas that cost real time",
    "This checkout's backend/.env sets PORT=3399, not the 3000 every README example uses - so a "
    "curl against 3000 fails with nothing in the log. It also sets LOG_LEVEL=warn, which suppresses "
    "the boot lines, so a server that is up and healthy looks like a server that hung. Separately, "
    "the C.UTF-8 locale above is not optional: a case-insensitive unique index on email addresses "
    "backs the one-open-lead-per-address rule, and under a C ctype two rows that should collide "
    "would not."
)

# =============================================================== 10. status
d.running = "10. What is not built, and what is not proven"
d.new_page()
d.h1("What is not built, and what is not proven", kicker="Section 10")

d.body(
    "This section is deliberately specific, because the difference between 'not built' and 'built "
    "but unverified' is the difference between a roadmap and a risk."
)

d.h2("Not built yet, on purpose")
d.table(
    ["Missing", "Why it is missing"],
    [
        ["Password reset", "Needs the platform to send mail from its own address rather than a "
                           "firm's. Today an operator resets it."],
        ["Staff invitations", "Same reason. Today an operator creates each login."],
        ["The rest of the dashboard", "Clients, the compliance calendar, invoices and the error log "
                                      "are all API-only so far. The approval queue was built first "
                                      "because without it the drafting service was finished and "
                                      "unusable by the people it was for."],
        ["A dashboard test suite", "The pages are thin and the logic they call is tested in the "
                                   "backend. That is a reason to write the first ones against the "
                                   "API rather than the DOM, not a reason to skip them."],
    ],
    [26, 74],
)

d.h2("Built but not yet proven")
d.table(
    ["Open item", "What is missing, and why the test suite cannot close it"],
    [
        ["Inbox placement", "Whether mail lands in Inbox rather than Spam or Promotions on Gmail, "
                            "Outlook and an Indian consumer provider. Needs a real app password "
                            "and real recipient accounts. Everything else about sending is proven, "
                            "including a genuine TLS handshake against a verified certificate - "
                            "what is left is specifically what the receiving providers do with it."],
        ["AI parity, judged by a CA", "Whether a drafted message actually reads better than the "
                                      "template. The tests prove a bad draft cannot reach a client, "
                                      "which is a different question. It needs a real key and a "
                                      "real partner's judgement, via `--compare` over one firm's "
                                      "recent messages."],
    ],
    [24, 76],
)

d.h2("The honest way to switch a firm's AI on")
d.body(
    "Run the comparison over that firm's own recent messages, read it with the partner, and store "
    "their key only once they have seen it. That is also the honest way to sell it, since the "
    "fallback is what they are already getting."
)

d.h2("What it costs to run")
d.body(
    "Nothing but the host. Postgres, Node and every dependency in both packages are MIT, ISC, "
    "BSD-3-Clause or Apache-2.0 - no dual-licensed package with a paid tier, and no managed service "
    "that meters. That constraint was checked by walking the installed licences rather than by "
    "assuming."
)
d.body(
    "The one thing that can meter is model inference, and it is optional in the strong sense: with "
    "no key configured anywhere, every reminder still goes out in template wording. Where a firm "
    "does want it, the preferred arrangement is the firm's own key in the vault - their quota, "
    "their bill - and spend is bounded per firm per day regardless."
)

d.y -= 6
d.line(ML, d.y, PW - MR, d.y, 0.7, RULE)
d.y -= 16
d.text(ML, d.y, "Generated by make_system_pdf.py from the source of the Phase 1-5 system.",
       "F3", 8.6, MUTED)

pages = d.save(OUT)
print("wrote %s (%d pages)" % (OUT, pages))
