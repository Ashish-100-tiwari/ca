#!/usr/bin/env python3
"""Emit the 7 Google Sheet tabs as header-only CSVs, and verify against the workflow.

The header lists below are the contract. This script cross-checks them against every
column the email-only workflow actually writes, so the template cannot silently drift
from the nodes. Headers only — no sample rows, because a plausible-looking sample
email address in Compliance_Calendar would get a real reminder sent to it.

Run: python3 make_sheet_template.py
"""
import csv
import json
import os
import sys

WF = "CA_Firm_Automation_email_only.json"
OUTDIR = "sheet_template"

# tab -> (columns, who maintains it)
TABS = {
    "Clients": (
        ["client_id", "name", "email", "phone"],
        "you (the firm) — the master list; email is mandatory",
    ),
    "Compliance_Calendar": (
        ["compliance_id", "client_id", "client_name", "email", "phone",
         "compliance_type", "due_date", "status", "reminder_count", "last_reminder_date"],
        "you — one row per client per filing; the workflow updates the last two",
    ),
    "Documents_Tracker": (
        ["doc_id", "client_id", "client_name", "email", "phone", "compliance_type",
         "document_name", "requested_date", "status", "followup_count",
         "last_followup_date", "received_date"],
        "the workflow creates rows; YOU must set status to Received when a doc arrives",
    ),
    "Leads": (
        ["lead_id", "name", "email", "phone", "source", "status", "requirement",
         "urgency", "followup_date", "followup_attempts", "created_at", "notes"],
        "the workflow — do not hand-edit while it runs",
    ),
    "Invoices": (
        ["invoice_id", "client_id", "client_name", "email", "phone", "amount",
         "currency", "due_date", "status", "reminder_count", "last_reminder_date",
         "escalated"],
        "you — raise the invoice row; the workflow updates reminder state",
    ),
    "Query_Log": (
        ["log_id", "client_id", "email", "channel", "query_text", "ai_response",
         "timestamp"],
        "the workflow — append only, your record of what the AI answered",
    ),
    "Error_Log": (
        ["error_id", "workflow_name", "node_name", "error_message", "timestamp"],
        "the workflow — append only; check it when something looks wrong",
    ),
}


def columns_written_by_workflow(path):
    """tab -> set of column names the workflow writes."""
    with open(path, encoding="utf-8") as f:
        wf = json.load(f)
    out = {}
    for node in wf["nodes"]:
        if node["type"] != "n8n-nodes-base.googleSheets":
            continue
        p = node["parameters"]
        tab = (p.get("sheetName") or {}).get("cachedResultName")
        if not tab:
            continue
        cols = p.get("columns") or {}
        written = set((cols.get("value") or {}).keys())
        written |= set(cols.get("matchingColumns") or [])
        out.setdefault(tab, set()).update(written)
    return out


if not os.path.exists(WF):
    sys.exit("error: %s not found — run build_email_only.py first." % WF)

written = columns_written_by_workflow(WF)

problems = []
for tab, cols in written.items():
    if tab not in TABS:
        problems.append("workflow writes to unknown tab %r" % tab)
        continue
    declared = set(TABS[tab][0])
    for missing in sorted(cols - declared):
        problems.append("%s: workflow writes %r but the template has no such column"
                        % (tab, missing))
for tab in TABS:
    if tab not in written:
        # read-only tabs are expected: Clients is never written by the workflow
        if tab != "Clients":
            problems.append("%s: template declares a tab the workflow never touches" % tab)

if problems:
    print("TEMPLATE / WORKFLOW MISMATCH")
    for p in problems:
        print("  -", p)
    sys.exit(1)

os.makedirs(OUTDIR, exist_ok=True)
for tab, (cols, owner) in TABS.items():
    path = os.path.join(OUTDIR, "%s.csv" % tab)
    with open(path, "w", newline="", encoding="utf-8") as f:
        csv.writer(f).writerow(cols)
    print("%-22s %2d cols  (%s)" % (tab, len(cols), owner))

print("\nwrote %d header-only CSVs to %s/" % (len(TABS), OUTDIR))
print("cross-check against %s: OK" % WF)
print("\nImport each CSV as its own tab, named exactly as the file (no .csv).")
