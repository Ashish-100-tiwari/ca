# Google Sheet Template — Email Edition

One spreadsheet, seven tabs. Tab names and column headers must match **exactly** —
the workflow addresses columns by header text, so a renamed or reordered header
breaks that node silently.

Generate the header CSVs with `python3 make_sheet_template.py`, then import each
one into its own tab. The script cross-checks the headers against the workflow, so
it fails loudly if the two ever drift apart.

**Formats that matter**

- All dates are `YYYY-MM-DD`. The scheduling code compares dates as strings after
  slicing to 10 characters, so `20/09/2026` or `Sep 20 2026` will be ignored and
  the reminder will never fire. Set those columns to plain text or format the
  column as `YYYY-MM-DD` in Sheets.
- `email` is mandatory wherever a client is contacted. Rows with a blank or
  malformed address are skipped by the four daily branches by design, so a typo
  means silence rather than an error — check `Error_Log` and the tab itself if a
  client says they never heard from you.
- Numeric counters (`reminder_count`, `followup_count`, `followup_attempts`) start
  at `0`, not blank, on rows you create by hand.

---

## Clients — you maintain this

The master list. Every other tab keys off `client_id`, and a client with no email
address cannot be contacted at all in the email edition.

| Column | Notes |
|---|---|
| `client_id` | Your own reference, e.g. `CL-001`. Must be unique and stable. |
| `name` | Used in message greetings. |
| `email` | **Mandatory.** Matched against inbound mail to recognise the sender. |
| `phone` | Stored for the partner to call; never used to send anything. |

## Compliance_Calendar — you maintain this

One row per client per filing per period. Branch 6 reads it every morning and
writes back only `reminder_count` and `last_reminder_date`.

| Column | Notes |
|---|---|
| `compliance_id` | Unique key, e.g. `GST-CL001-2026-08`. Rows are matched on this. |
| `client_id`, `client_name`, `email`, `phone` | Copy from Clients. |
| `compliance_type` | Free text shown to the client, e.g. `GSTR-3B`, `ITR`, `TDS`, `ROC`. |
| `due_date` | `YYYY-MM-DD`. Reminders fire at 7, 3 and 1 days before, on the day, and once overdue. |
| `status` | Set to `Filed` to stop reminders. Anything else is treated as open. |
| `reminder_count`, `last_reminder_date` | Workflow-managed. Start at `0` / blank. |

## Documents_Tracker — the workflow creates rows

Branch 4 appends one Pending row per requested document. Branch 7 chases them.

| Column | Notes |
|---|---|
| `doc_id` | Generated. Rows are matched on this. |
| `client_id`, `client_name`, `email`, `phone` | Filled from Clients at request time. |
| `compliance_type`, `document_name` | What was asked for. |
| `requested_date` | Set on creation. |
| `status` | `Pending` → chased every 3 days. **Set to `Received` yourself when the document arrives.** |
| `followup_count`, `last_followup_date` | Workflow-managed. |
| `received_date` | Fill in when you mark a row Received. Not written automatically in Phase 0. |

> **Important operational step.** The email edition has no automatic document-receipt
> detection — that was the WhatsApp media path, and attachment-based detection is
> Phase 2 work. Until then, a `Pending` row is chased every 3 days indefinitely, with
> the partner emailed from the third follow-up onward. Someone must mark rows
> `Received`, or clients will keep getting reminders for documents they already sent.

## Leads — the workflow manages this

Do not hand-edit while the workflow is running; Branch 8 writes back on a schedule.

| Column | Notes |
|---|---|
| `lead_id` | Generated. Rows are matched on this. |
| `name`, `email`, `phone` | `phone` is blank for email-originated leads. |
| `source` | `Website` or `Email`. |
| `status` | `New` → `Qualifying` → your own values. `Converted`, `Lost` and `Cold-Closed` stop follow-ups. |
| `requirement`, `urgency` | Filled by the AI classifier. |
| `followup_date` | Next nudge, `YYYY-MM-DD`. Blank once closed. |
| `followup_attempts` | Auto-closes to `Cold-Closed` at 4. |
| `created_at`, `notes` | Timestamp and the original enquiry text. |

Two columns from the original prototype (`business_type`, `qualification_score`) are
not written in the email edition — the WhatsApp qualification agent produced them.
They are omitted from the template rather than left permanently blank.

## Invoices — you raise the rows

| Column | Notes |
|---|---|
| `invoice_id` | Your invoice number. Rows are matched on this. |
| `client_id`, `client_name`, `email`, `phone` | Copy from Clients. |
| `amount`, `currency` | `currency` defaults to `INR` if blank. |
| `due_date` | `YYYY-MM-DD`. Drives the five reminder stages. |
| `status` | Set to `Paid` (or let Branch 5 do it) to stop all reminders. |
| `reminder_count`, `last_reminder_date` | Workflow-managed. |
| `escalated` | Auto-set to `Yes` past 15 days overdue. |

## Query_Log — append only

Every inbound support question and the AI answer that went out: `log_id`,
`client_id`, `email`, `channel`, `query_text`, `ai_response`, `timestamp`.
This is your record if a client ever disputes what they were told — keep it.

## Error_Log — append only

`error_id`, `workflow_name`, `node_name`, `error_message`, `timestamp`. Every
failing node writes here and emails the partner. An empty Error_Log after a week
of running is the signal you want.
