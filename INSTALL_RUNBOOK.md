# Install Runbook — CA Firm Automation, Email Edition

For installing on **the firm's own n8n instance**. The firm owns the n8n, the Sheet,
the mailbox and the Groq key; you configure and hand over. Nothing here requires a
purchased licence.

Target: under 90 minutes per firm. Record your actual time — that number is the
business case for automating onboarding later.

---

## Before you start — collect from the firm

| Item | Where they get it |
|---|---|
| Firm mailbox address | Their existing office mailbox, e.g. `office@sharmaca.in` |
| Google App Password for it | Google Account → Security → 2-Step Verification → App passwords |
| Partner email for alerts | Whoever should get escalations; may be the same mailbox |
| Firm name, exactly as it should appear | e.g. `Sharma & Associates` |
| Client list | Name, email, phone, and their own client reference |

**The app password requires 2-Step Verification to be enabled on that Google
account.** If the option is missing, 2SV is off — turn it on first. Confirm app
passwords are still offered for the account type before promising a timeline; if the
firm is on Workspace with them disabled by policy, use the internal-OAuth-client
route instead (see Troubleshooting).

Treat the app password as full mailbox access. Never put it in email or chat — enter
it directly into n8n, and note in your service agreement what you can access.

---

## 1. Build the workflow file (5 min)

```bash
python3 build_email_only.py          # -> CA_Firm_Automation_email_only.json
python3 make_sheet_template.py       # -> sheet_template/*.csv
node test_email_guards.js            # 23 checks, all must pass
```

Then edit the four values at the top of `configure.sh` and run it:

```bash
bash configure.sh --dry-run          # validates, writes nothing
bash configure.sh                    # -> ...email_only.configured.json
```

It refuses to run on a missing value, a malformed email address, a Sheet URL pasted
where the ID belongs, or a firm name containing quotes or angle brackets. The output
report should end with `no placeholders or retired channel references remain`.

## 2. Create the Google Sheet (15 min)

1. New spreadsheet in the firm's Google Drive.
2. Import each `sheet_template/*.csv` as its own tab, named exactly as the file
   without the extension: `Clients`, `Compliance_Calendar`, `Documents_Tracker`,
   `Leads`, `Invoices`, `Query_Log`, `Error_Log`.
3. Delete the default `Sheet1`.
4. Fill `Clients` from their client list. **Every row needs an email address** —
   rows without one are silently skipped by every reminder branch.
5. Fill `Compliance_Calendar` with the filings you want chased. Dates must be
   `YYYY-MM-DD`; see `SHEET_TEMPLATE.md` for why.
6. The Sheet ID is the part of the URL between `/d/` and `/edit`.

## 3. Create the four credentials in n8n (20 min)

Names must match exactly — the imported workflow looks them up by name.

**`Google Sheets - CA Firm`** — Google Sheets OAuth2. Sign in as the account that
owns the Sheet.

**`Firm Gmail SMTP`** — SMTP credential:
- Host `smtp.gmail.com`, Port `465`, SSL/TLS **on**
- User: the firm mailbox, Password: the app password

**`Firm Gmail IMAP`** — IMAP credential:
- Host `imap.gmail.com`, Port `993`, SSL/TLS **on**
- Same user and app password

**`Groq API Key (OpenAI Compatible)`** — the OpenAI credential type, with the Groq
API key as the key. Leave the base URL alone; it is already set on the model node
(`https://api.groq.com/openai/v1`).

## 4. Import and link (10 min)

1. n8n → Workflows → Import from File → the `.configured.json`.
2. Open each node showing a credential warning and pick the credential by name.
   n8n rewrites credential IDs on import, so this step is expected — the placeholder
   IDs in the file are not meant to resolve.
3. Settings → Timezone: set to `Asia/Kolkata` (or the firm's). **The four daily
   schedules run against the instance timezone** — get this wrong and reminders go
   out in the middle of the night.
4. Leave the workflow inactive until the smoke test passes.

## 5. Smoke test (25 min)

Run these with the workflow **inactive**, using n8n's manual execution, except where
noted. Use your own address as a test client — create a `Clients` row for yourself.

| # | Test | Expected |
|---|---|---|
| 1 | Execute `Get All Clients (Email)` alone | Your client rows come back. If empty, the Sheet ID or tab name is wrong. |
| 2 | Execute `Send Email - Document Request` with pinned data | Mail arrives, From shows the firm name, and there is **no n8n footer**. |
| 3 | Activate the workflow, then email the firm mailbox from a different address | Within a minute you get an AI reply. Check `Query_Log` gained a row. |
| 4 | Reply to that reply | You should **not** get an answer to an answer that never ends — but do confirm the loop guard: send a message with subject `Out of Office: away` and verify no reply is generated. |
| 5 | `POST` a test lead to the website webhook | 200 response, a `Leads` row, and an opening email. |
| 6 | `POST` a document request for your test client | Pending rows in `Documents_Tracker` and one email listing the documents. |
| 7 | Add a `Compliance_Calendar` row due in exactly 3 days, then execute Branch 6 manually | One reminder email; `reminder_count` increments. |
| 8 | Break something on purpose (e.g. a bad Sheet tab name) and run it | An `Error_Log` row plus an alert email to the partner. Then undo it. |

Test 4 is the one not to skip. A reply loop between two automated systems is
visible to the firm's clients and is the worst way to lose a Phase 0 customer.

## 6. Hand over (15 min)

Walk the firm through, in this order:

1. **Marking documents Received.** This is manual in Phase 0 and it is the one thing
   they must do. Show them the `Documents_Tracker` tab and the `status` column, and
   be explicit: a row left `Pending` is chased every 3 days indefinitely, and the
   partner gets an email from the third follow-up onward.
2. Raising invoice rows, and that marking `Paid` stops reminders.
3. Keeping `Compliance_Calendar` current — the reminders are only as good as the
   due dates.
4. Where `Error_Log` is and that alerts arrive by email.
5. That AI replies go out automatically. If they are uneasy about that on tax
   substance — most partners are — turn Branch 3's support reply off and leave the
   reminder branches on. That is a one-node change and it is often the difference
   between a signed install and a stalled one.
6. Add a Gmail filter so internal team mail skips the inbox, or the support agent
   will answer their own staff.

## 7. Record for Phase 0 exit criteria

Per firm, write down:

- Install time, start to hand-over.
- Which branches you enabled, and which the firm asked you to turn off.
- **Open and reply rates** on document-chase emails after two weeks. This is the
  number that decides whether the backend build is worth starting.
- Anything they asked for that does not exist.

---

## Troubleshooting

**SMTP auth fails.** Almost always the app password: it must be entered without
spaces, and it belongs to the same account as the User field. A normal account
password will not work once 2SV is on.

**IMAP connects but nothing triggers.** The trigger only picks up unread mail and
marks it read. If you have been reading the inbox in a browser, send a fresh test.
Check the mail is in `INBOX`, not filtered to a label.

**Emails land in spam.** Sending is through Google's own infrastructure, so this is
usually content or reputation, not authentication. Check whether the firm's domain
has SPF and DKIM set up for Google Workspace, and avoid all-caps subjects and
payment-chasing phrasing in the AI prompts.

**A client says they got nothing.** Check, in order: the row's `email` cell (blank or
malformed rows are skipped by design), `Error_Log`, and whether the daily send hit
Gmail's cap — roughly 500 recipients/day on consumer accounts, about 2,000 on
Workspace.

**Reminders fire at the wrong hour.** Instance timezone, not the node. See step 4.3.

**App passwords are unavailable or blocked by Workspace policy.** Fall back to the
firm creating an OAuth client in their own Google Cloud project as an *internal*
app, which needs no Google verification, and use Gmail nodes instead of SMTP/IMAP.
More setup steps, so treat it as the exception.

**Duplicate rows in Leads.** Expected in Phase 0: rows are matched on `lead_id`, so a
repeat enquirer creates a second row rather than overwriting the first. This is
deliberate — the alternative was matching on `phone`, which is blank for every
email lead and would have made them all overwrite each other. Proper upsert comes
with Postgres in Phase 1.

## Known Phase 0 limitations — say these out loud at hand-over

- No automatic document-receipt detection; someone marks rows `Received`.
- Replies are not RFC-threaded (the SMTP node cannot set `In-Reply-To`), so
  follow-ups may appear as separate messages in some mail clients rather than in
  one thread. The `Re:` subject keeps most clients grouping them.
- Gmail sending caps apply per mailbox.
- Branch 8 (automated lead nurture) should stay off until a practising CA has
  reviewed it against ICAI rules on solicitation.
