#!/usr/bin/env python3
"""Phase 0: derive the email-only workflow from the original multi-channel prototype.

Reads  CA_Firm_Automation_n8n_workflow.json      (original, never modified)
Writes CA_Firm_Automation_email_only.json        (template with placeholders)

Transformations
  1. Delete Branch 1 (WhatsApp router) — computed by reachability, not hardcoded.
  2. Delete the 7 remaining WhatsApp send nodes + the now-pointless 'Has Phone?' gate.
  3. Gmail nodes        -> emailSend  (SMTP, app password)
     Gmail trigger      -> emailReadImap (IMAP, app password)
     Telegram nodes     -> emailSend to the partner
  4. Retire WhatsApp/Telegram placeholders, introduce PARTNER_EMAIL / FIRM_EMAIL.
  5. Rewrite sticky notes to describe the email-only design.
  6. Validate: no dangling connections, no orphans, no stale $('node') references,
     no leftover retired placeholders.

Run: python3 build_email_only.py
"""
import json
import re
import sys

SRC = "CA_Firm_Automation_n8n_workflow.json"
OUT = "CA_Firm_Automation_email_only.json"

FIRM = "YOUR_CA_FIRM_NAME_PLACEHOLDER"
FROM = '"YOUR_CA_FIRM_NAME_PLACEHOLDER" <FIRM_EMAIL_PLACEHOLDER>'
PARTNER = "PARTNER_EMAIL_PLACEHOLDER"

SMTP_CRED = {"smtp": {"id": "SMTP_CRED_ID", "name": "Firm Gmail SMTP"}}
IMAP_CRED = {"imap": {"id": "IMAP_CRED_ID", "name": "Firm Gmail IMAP"}}


# ----------------------------------------------------------------- graph helpers
def successors(conns, name):
    out = []
    for kind, branches in conns.get(name, {}).items():
        if kind != "main":
            continue
        for branch in branches:
            for c in branch or []:
                out.append(c["node"])
    return out


def reachable(conns, root):
    seen, stack = set(), [root]
    while stack:
        n = stack.pop()
        if n in seen:
            continue
        seen.add(n)
        stack.extend(successors(conns, n))
    return seen


# --------------------------------------------------------------------- load
with open(SRC, encoding="utf-8") as f:
    wf = json.load(f)

nodes = {n["name"]: n for n in wf["nodes"]}
conns = wf["connections"]

TRIGGER_TYPES = (
    "n8n-nodes-base.webhook",
    "n8n-nodes-base.scheduleTrigger",
    "n8n-nodes-base.gmailTrigger",
    "n8n-nodes-base.errorTrigger",
)
triggers = [n["name"] for n in wf["nodes"] if n["type"] in TRIGGER_TYPES]

# --- 1. Branch 1: everything reachable only from the WhatsApp webhook
WA_HOOK = "WhatsApp Incoming Webhook"
wa_reach = reachable(conns, WA_HOOK)
other_reach = set().union(*(reachable(conns, t) for t in triggers if t != WA_HOOK))
branch1 = wa_reach - other_reach

# AI sub-nodes hang off agents via reverse edges (ai_memory / ai_languageModel).
# Delete one ONLY if every node it feeds is going away — the Groq model is shared
# with the surviving chains and must be kept.
ai_orphans = set()
for src, outs in conns.items():
    fed = [
        c["node"]
        for kind, branches in outs.items() if kind != "main"
        for branch in branches for c in (branch or [])
    ]
    if fed and all(n in branch1 for n in fed):
        ai_orphans.add(src)

# --- 2. WhatsApp senders elsewhere + the gate that only fed one
wa_senders = {
    n["name"]
    for n in wf["nodes"]
    if n["type"] == "n8n-nodes-base.httpRequest"
    and "graph.facebook.com" in json.dumps(n.get("parameters", {}))
}
gates = {"Has Phone?"}

delete = branch1 | ai_orphans | wa_senders | gates
missing = delete - set(nodes)
if missing:
    sys.exit("expected nodes not found: %s" % sorted(missing))

# sanity: nothing we delete may be a non-leaf whose successors survive
for name in sorted(wa_senders | gates):
    live_succ = [s for s in successors(conns, name) if s not in delete]
    live_succ = [s for s in live_succ if s != "Build Error Log Entry"]
    if live_succ:
        sys.exit("refusing to delete %r — it still feeds %s" % (name, live_succ))

wf["nodes"] = [n for n in wf["nodes"] if n["name"] not in delete]
nodes = {n["name"]: n for n in wf["nodes"]}

# prune connections: drop deleted sources, and deleted targets
new_conns = {}
for src, outs in conns.items():
    if src in delete:
        continue
    kept_kinds = {}
    for kind, branches in outs.items():
        pruned = [[c for c in (b or []) if c["node"] not in delete] for b in branches]
        while pruned and not pruned[-1]:
            pruned.pop()                      # trim trailing empty outputs
        if pruned:
            kept_kinds[kind] = pruned
    if kept_kinds:
        new_conns[src] = kept_kinds
conns = wf["connections"] = new_conns


# ------------------------------------------------- 3. channel node conversions
def email_send(name, node, to_expr, subject, text_expr, position=None):
    """Rebuild a node in place as an SMTP emailSend node."""
    node["type"] = "n8n-nodes-base.emailSend"
    node["typeVersion"] = 2.1
    node["parameters"] = {
        "fromEmail": FROM,
        "toEmail": to_expr,
        "subject": subject,
        "emailFormat": "text",
        "text": text_expr,
        # n8n appends its own footer by default — unacceptable on client mail
        "options": {"appendAttribution": False},
    }
    node["credentials"] = dict(SMTP_CRED)
    if position:
        node["position"] = position
    return node


converted = {"gmail": 0, "telegram": 0, "trigger": 0}

for node in wf["nodes"]:
    t = node["type"]

    # 3a. Gmail send -> SMTP send (field names differ: sendTo/message -> toEmail/text)
    if t == "n8n-nodes-base.gmail":
        p = node["parameters"]
        email_send(node["name"], node, p.get("sendTo", ""), p.get("subject", ""),
                   p.get("message", ""))
        converted["gmail"] += 1

    # 3b. Gmail trigger -> IMAP trigger
    elif t == "n8n-nodes-base.gmailTrigger":
        node["type"] = "n8n-nodes-base.emailReadImap"
        node["typeVersion"] = 2
        node["name"] = "Inbound Email Trigger (IMAP)"
        node["parameters"] = {
            "mailbox": "INBOX",
            "postProcessAction": "read",     # mark seen so it is not re-fetched
            "format": "simple",
            "options": {},
        }
        node["credentials"] = dict(IMAP_CRED)
        converted["trigger"] += 1

# rename the trigger everywhere it is referenced
OLD_TRIG, NEW_TRIG = "New Client Email Trigger", "Inbound Email Trigger (IMAP)"
if OLD_TRIG in conns:
    conns[NEW_TRIG] = conns.pop(OLD_TRIG)

# 3c. Telegram partner alerts -> partner emails
PARTNER_ALERTS = {
    "Notify Partner - Workflow Error": (
        "=Automation error: {{ $json.node_name }}",
        "={{ 'An automated step failed.\\n\\nWorkflow: ' + $json.workflow_name"
        " + '\\nNode: ' + $json.node_name"
        " + '\\nError: ' + $json.error_message"
        " + '\\nTime: ' + $json.timestamp"
        " + '\\n\\nLogged to the Error_Log tab.' }}",
    ),
    "Notify Partner - Urgent Website Lead": (
        "=Urgent website lead: {{ $json.name }}",
        "={{ 'An urgent enquiry came in from the website.\\n\\nName: ' + $json.name"
        " + '\\nPhone: ' + $json.phone"
        " + '\\nEmail: ' + $json.email"
        " + '\\nRequirement: ' + $json.requirement"
        " + '\\n\\nAn opening reply has already been emailed.' }}",
    ),
    "Notify Partner - Compliance Overdue": (
        "=Compliance overdue: {{ $json.client_name }} - {{ $json.compliance_type }}",
        "={{ 'A filing is past its due date.\\n\\nClient: ' + $json.client_name"
        " + '\\nType: ' + $json.compliance_type"
        " + '\\nDue: ' + $json.due_date"
        " + '\\nDays overdue: ' + $json.days_overdue"
        " + '\\n\\nReminders have been sent. A direct call may be needed.' }}",
    ),
    "Notify Partner - Document Escalation": (
        "=Document still pending: {{ $json.client_name }}",
        "={{ 'A client has not sent a requested document.\\n\\nClient: ' + $json.client_name"
        " + '\\nDocument: ' + $json.document_name"
        " + '\\nFollow-ups sent: ' + ($json.followup_count + 1)"
        " + '\\n\\nConsider a direct call.' }}",
    ),
    "Notify Partner - Escalate Invoice": (
        "=Invoice severely overdue: {{ $json.client_name }}",
        "={{ 'An invoice is more than 15 days overdue.\\n\\nClient: ' + $json.client_name"
        " + '\\nAmount: ' + $json.currency + ' ' + $json.amount"
        " + '\\nDays overdue: ' + $json.days_overdue"
        " + '\\n\\nThe invoice has been flagged as escalated.' }}",
    ),
}
for node in wf["nodes"]:
    if node["type"] == "n8n-nodes-base.telegram":
        subject, body = PARTNER_ALERTS[node["name"]]
        email_send(node["name"], node, PARTNER, subject, body)
        converted["telegram"] += 1

# --------------------------------- rewrite the inbound parser for IMAP + loop safety
IMAP_PARSE = r"""// IMAP output shape varies by n8n version and by 'format' setting, so read
// defensively. Also guards against auto-reply loops: this branch sends a reply,
// so it must never answer a bot, a mailing list, or our own outgoing mail.
const j = $json;

function headerLookup(name) {
  const want = name.toLowerCase();
  const h = j.headers;
  if (Array.isArray(h)) {
    const hit = h.find(x => String(x.name || '').toLowerCase() === want);
    return hit ? String(hit.value || '') : '';
  }
  if (h && typeof h === 'object') {
    for (const k of Object.keys(h)) {
      if (k.toLowerCase() === want) {
        const v = h[k];
        return typeof v === 'string' ? v : String(v && v.value ? v.value : '');
      }
    }
  }
  return '';
}

// 'from' may be a string, or { text, value: [{ address }] }
let fromRaw = '';
if (typeof j.from === 'string') fromRaw = j.from;
else if (j.from && typeof j.from === 'object') {
  fromRaw = (j.from.value && j.from.value[0] && j.from.value[0].address) || j.from.text || '';
}
if (!fromRaw) fromRaw = headerLookup('from');

const match = String(fromRaw).match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
const senderEmail = (match ? match[0] : String(fromRaw)).toLowerCase().trim();

const subject = j.subject || headerLookup('subject') || '';
const bodyText = j.text || j.textPlain || j.body || j.snippet || '';
const messageId = j.messageId || headerLookup('message-id') || j.id || '';

// --- loop and noise guards: returning [] stops this branch silently
const FIRM_EMAIL = 'FIRM_EMAIL_PLACEHOLDER'.toLowerCase();
const isSelf = senderEmail === FIRM_EMAIL;
const isAutomated =
  !!headerLookup('auto-submitted').replace(/no/i, '') ||
  !!headerLookup('list-id') ||
  !!headerLookup('list-unsubscribe') ||
  /^(bulk|list|junk|auto_reply)$/i.test(headerLookup('precedence').trim()) ||
  /(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce)/i.test(senderEmail);
const looksLikeAutoReply =
  /^(auto(matic)?[- ]?reply|out of office|automatic reply|undeliverable)/i.test(subject.trim());

if (!senderEmail || isSelf || isAutomated || looksLikeAutoReply) {
  return [];
}

return [{
  json: {
    sender_email: senderEmail,
    subject: subject,
    body_text: bodyText,
    thread_id: messageId,
  }
}];
"""
nodes = {n["name"]: n for n in wf["nodes"]}
nodes["Parse Email Sender & Body"]["parameters"]["jsCode"] = IMAP_PARSE

# --------------------------------------------- email-only correctness fixes
# (0) Pre-existing prototype bug: the support agent's sign-off instruction collapses
#     to `Sign off as "" Team.` — the firm name was lost to string escaping. Branch 3
#     is now the primary channel, so every AI reply would sign off blank.
BROKEN_SIGNOFF = """Sign off as "${'"'}${'"'} Team."""
FIXED_SIGNOFF = 'Sign off as "%s Team".' % FIRM
_ctx = nodes["Build Client Context Summary (Email)"]["parameters"]
if BROKEN_SIGNOFF not in _ctx["jsCode"]:
    sys.exit("sign-off fix: expected broken string not found — check it upstream")
_ctx["jsCode"] = _ctx["jsCode"].replace(BROKEN_SIGNOFF, FIXED_SIGNOFF, 1)

# (a) Three Leads nodes matched rows on 'phone'. Every email-originated lead has
#     an empty phone, so appendOrUpdate would match the first blank-phone row and
#     they would all overwrite each other. lead_id is written by all of them and
#     is unique, so match on that instead.
PHONE_MATCHED = [
    "Create Lead from Website",
    "Update Website Lead Classification",
    "Update Lead Followup Date",
]
for name in PHONE_MATCHED:
    cols = nodes[name]["parameters"]["columns"]
    if cols.get("matchingColumns") != ["phone"]:
        sys.exit("%s: expected matchingColumns ['phone'], found %r"
                 % (name, cols.get("matchingColumns")))
    cols["matchingColumns"] = ["lead_id"]
    for entry in cols.get("schema") or []:
        if entry.get("displayName") == "lead_id":
            entry["canBeUsedToMatch"] = True

# (b) The four daily branches select rows without checking that an email address
#     exists. A blank cell would fail the SMTP send every single day and emit an
#     Error_Log row plus a partner alert each time. Filter unreachable rows out of
#     the send path; they stay in the sheet for the firm to fix.
EMAIL_GUARD_HELPER = (
    "const hasEmail = (v) => "
    "/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(String(v || '').trim());\n"
)
EMAIL_GUARDS = {
    "Compute Days Until Due & Filter": "  if (!stage) continue;\n",
    "Compute Pending Docs Needing Followup": "  if (gap === null || gap < 3) continue;\n",
    "Compute Leads Needing Followup":
        "  if (String(r.followup_date).slice(0, 10) > todayStr) continue;\n",
    "Compute Invoice Reminder Stage": "  if (!stage) continue;\n",
}
for name, anchor in EMAIL_GUARDS.items():
    code = nodes[name]["parameters"]["jsCode"]
    if anchor not in code:
        sys.exit("%s: email-guard anchor not found, refusing to patch blindly" % name)
    code = code.replace(
        anchor,
        anchor + "  if (!hasEmail(r.email)) continue;  // email-only: unreachable row\n",
        1,
    )
    nodes[name]["parameters"]["jsCode"] = EMAIL_GUARD_HELPER + code

# (c) Six drafting prompts still ask for WhatsApp-style copy. Email is now the only
#     channel, and "WhatsApp friendly" makes the model write terse, chat-register
#     lines that read as unprofessional in a mail client. Rewrite the register
#     instruction; leave the line counts alone.
PROMPT_REWRITES = {
    "Draft Document Request Message": [
        ("(WhatsApp/email friendly, 4-6 lines)", "(email, 4-6 lines)"),
    ],
    "Draft Payment Thank You Message": [
        ("(WhatsApp/email friendly, 2-4 lines)", "(email, 2-4 lines)"),
    ],
    "Draft Lead Followup Message": [
        ("(WhatsApp/email friendly, 2-4 lines)", "(email, 2-4 lines)"),
    ],
    "Draft Compliance Reminder": [
        ("a short WhatsApp/email-friendly compliance reminder",
         "a short, professional email compliance reminder"),
    ],
    "Draft Document Followup Message": [
        ("a short WhatsApp/email-friendly follow-up",
         "a short, professional email follow-up"),
    ],
    "Draft Invoice Reminder Message": [
        ("a short WhatsApp/email-friendly payment reminder",
         "a short, professional email payment reminder"),
    ],
}
for name, pairs in PROMPT_REWRITES.items():
    text = nodes[name]["parameters"]["text"]
    for old, new in pairs:
        if old not in text:
            sys.exit("%s: prompt text %r not found, refusing to patch blindly"
                     % (name, old))
        text = text.replace(old, new, 1)
    nodes[name]["parameters"]["text"] = text

# The support agent's own prompt compares registers ("not WhatsApp-casual"). With
# WhatsApp gone the comparison is meaningless; say what the tone should be instead.
_CASUAL_OLD = "(email tone, not WhatsApp-casual)"
_CASUAL_NEW = "(professional written email tone, never chat-casual)"
if _CASUAL_OLD not in _ctx["jsCode"]:
    sys.exit("support prompt: tone instruction not found, refusing to patch blindly")
_ctx["jsCode"] = _ctx["jsCode"].replace(_CASUAL_OLD, _CASUAL_NEW, 1)

# --------------------------------------------------------- 5. sticky note rewrite
STICKIES = {
    "## BRANCH 2": """## BRANCH 2 — Website Lead Form
Use Case 4: enquiry -> AI opening question + classification -> email reply + partner alert.

Expects POST JSON body: { name, phone, email, message, source }
Only the email address is used for the reply; phone is stored for the partner to call.

SETUP: point your website contact/enquiry form to this webhook URL.""",
    "## BRANCH 3": """## BRANCH 3 — Inbound Email (Support + Leads)
Use Case 1 (support) + Use Case 4 (email leads). This is the only inbound channel.

Polls the firm's mailbox over IMAP. Known-client senders get the AI Support Agent,
grounded in that client's live compliance and document rows. Unknown senders are
logged as a new Lead and get an AI-drafted opening reply.

The parser drops auto-replies, mailing lists, no-reply senders and our own mail,
so the workflow cannot get into a reply loop with another automated system.

SETUP: connect the 'Firm Gmail IMAP' credential. Add a Gmail filter so internal
team mail skips the inbox, or this will answer your own staff.""",
    "## BRANCH 4": """## BRANCH 4 — Request Documents (Partner-initiated)
Use Case 2a: partner/system POSTs { client_id, compliance_type, documents:[...] }
-> creates Pending rows in Documents_Tracker + emails an AI-drafted request.

Call this from a Notion/Airtable button, another workflow, or curl/Postman
whenever a new compliance task starts and documents are needed.""",
    "## BRANCH 5": """## BRANCH 5 — Payment Confirmation
Use Case 5 (status update half): POST { invoice_id, amount_paid, payment_date }
-> marks the Invoices row Paid + emails a thank-you receipt.

Call from your payment gateway webhook (Razorpay/PayU/etc.) or manually when a
cash/cheque payment is recorded. Marking Paid also stops Branch 9's reminders.""",
    "## BRANCH 6": """## BRANCH 6 — Compliance Deadline & Reminder System
Use Case 3: GST/ITR/TDS/ROC deadlines -> email reminders at 7d/3d/1d/due-today/
overdue, tone escalates automatically. Overdue >3 days emails the partner.

SETUP: keep Compliance_Calendar due_date populated per client per filing.
Runs daily at 9:00 AM (instance timezone — check it under Settings).""",
    "## BRANCH 7": """## BRANCH 7 — Document Follow-up
Use Case 2c: any 'Pending' row in Documents_Tracker not followed-up in 3+ days
gets an AI-drafted email reminder (tone escalates by attempt). The 3rd+ follow-up
emails the partner to suggest a phone call.

Runs daily at 9:30 AM.""",
    "## BRANCH 8": """## BRANCH 8 — Lead Follow-up
Use Case 4 (automatic follow-ups): any open lead whose followup_date has arrived
gets an AI-drafted email nudge, then the next follow-up is scheduled +3 days.
After 4 attempts with no movement, status auto-set to Cold-Closed.

NOTE: automated nurture of prospects may engage ICAI rules on solicitation.
Have a practising CA sign this branch off before switching it on.

Runs daily at 10:00 AM.""",
    "## BRANCH 9": """## BRANCH 9 — Invoice / Payment Follow-up
Use Case 5 (reminders half): unpaid invoices get staged email reminders
(3d upcoming / due today / 1-7d / 8-15d / 15d+) with escalating tone.
>15 days overdue auto-flags escalated + emails the partner.

Runs daily at 10:30 AM. Pairs with Branch 5, which marks invoices Paid.""",
    "# CA FIRM": """# CA FIRM AUTOMATION SUITE — Email Edition (Phase 0)

Email-only. No WhatsApp, no Telegram, no paid licence anywhere.
One workflow, 5 use cases, 8 entry points:
1. Inbound Email (IMAP)        -> Support (UC1) + Email Leads (UC4)
2. Website Lead Webhook        -> Lead Qualification (UC4)
3. Request Documents Webhook   -> Document Collection ask (UC2)
4. Payment Confirmation Webhook-> Invoice status update (UC5)
5. Daily 9:00  -> Compliance Deadline Reminders (UC3)
6. Daily 9:30  -> Document Follow-up (UC2)
7. Daily 10:00 -> Lead Follow-up (UC4)
8. Daily 10:30 -> Invoice Payment Follow-up (UC5)
   (+ a workflow-level Error Trigger as a catch-all)

=== SETUP (run configure.sh, then create 3 credentials) ===
Placeholders filled by configure.sh:
- GOOGLE_SHEET_ID_CA_FIRM_DB   -> your Google Sheet ID
- FIRM_EMAIL_PLACEHOLDER       -> the firm mailbox that sends and receives
- PARTNER_EMAIL_PLACEHOLDER    -> where escalation alerts go
- YOUR_CA_FIRM_NAME_PLACEHOLDER-> appears in drafted messages and the From name

Credentials to create in n8n (names must match exactly):
- 'Google Sheets - CA Firm'  (OAuth2)
- 'Firm Gmail SMTP'  -> smtp.gmail.com : 465, SSL on, user = firm email,
                        password = Google App Password (needs 2-step verification)
- 'Firm Gmail IMAP'  -> imap.gmail.com : 993, SSL on, same user + app password
- 'Groq API Key (OpenAI Compatible)'  (OpenAI cred type; base URL already set)

Sheet tabs required: Clients, Documents_Tracker, Compliance_Calendar, Leads,
Invoices, Query_Log, Error_Log. Exact headers are in SHEET_TEMPLATE.md.

Every fallible node routes its error output into the shared 'Build Error Log Entry'
chain (Error_Log row + partner email). The Error Trigger feeds the same chain.

KNOWN PHASE 0 LIMITS: replies are not RFC-threaded (no In-Reply-To header on the
SMTP node), and Gmail caps sending at ~500/day consumer, ~2000/day Workspace.""",
}

kept_stickies = []
for node in wf["nodes"]:
    if node["type"] != "n8n-nodes-base.stickyNote":
        kept_stickies.append(node)
        continue
    content = node["parameters"].get("content", "")
    if content.startswith("## BRANCH 1"):
        continue                                  # WhatsApp router is gone
    for prefix, replacement in STICKIES.items():
        if content.startswith(prefix):
            node["parameters"]["content"] = replacement
            break
    kept_stickies.append(node)
wf["nodes"] = kept_stickies

# ------------------------------------------------------------- 4. placeholders
wf["name"] = "CA Firm Automation Suite - Email Edition (Phase 0)"
wf["active"] = False

text = json.dumps(wf, indent=2, ensure_ascii=False)

retired = [
    "WHATSAPP_PHONE_NUMBER_ID_PLACEHOLDER",
    "WHATSAPP_WEBHOOK_VERIFY_TOKEN_PLACEHOLDER",
    "TELEGRAM_PARTNER_CHAT_ID_PLACEHOLDER",
    "graph.facebook.com",
    "telegramApi",
]
leftovers = {p: text.count(p) for p in retired if p in text}

wf = json.loads(text)

# ------------------------------------------------------------------ validation
errors = []
names = {n["name"] for n in wf["nodes"]}

for src, outs in wf["connections"].items():
    if src not in names:
        errors.append("connection from unknown node %r" % src)
    for kind, branches in outs.items():
        for branch in branches:
            for c in branch or []:
                if c["node"] not in names:
                    errors.append("%s -> unknown node %r" % (src, c["node"]))

# orphan check: every non-sticky node reachable from a trigger, or an AI sub-node
trigs = [
    n["name"] for n in wf["nodes"]
    if n["type"] in ("n8n-nodes-base.webhook", "n8n-nodes-base.scheduleTrigger",
                     "n8n-nodes-base.emailReadImap", "n8n-nodes-base.errorTrigger")
]
covered = set().union(*(reachable(wf["connections"], t) for t in trigs))
ai_subnodes = {
    src for src, outs in wf["connections"].items()
    if any(k != "main" for k in outs)
}
for n in wf["nodes"]:
    if n["type"] == "n8n-nodes-base.stickyNote":
        continue
    if n["name"] not in covered and n["name"] not in ai_subnodes:
        errors.append("orphan node: %r" % n["name"])

# stale $('Deleted Node') references in surviving expressions
blob = json.dumps(wf)
for gone in sorted(delete):
    for pattern in ("$('%s')" % gone, '$("%s")' % gone):
        if pattern in blob:
            errors.append("stale reference to deleted node %r" % gone)
            break
if "$('%s')" % OLD_TRIG in blob or '$("%s")' % OLD_TRIG in blob:
    errors.append("stale reference to renamed trigger %r" % OLD_TRIG)

for p, c in leftovers.items():
    errors.append("retired token %r still present (%dx)" % (p, c))

# every LLM chain / agent must still have a language model wired in, and every
# agent its memory — pruning a shared sub-node would otherwise fail only at runtime
def incoming(kind):
    got = collections.defaultdict(list)
    for src, outs in wf["connections"].items():
        for branch in outs.get(kind, []):
            for c in branch or []:
                got[c["node"]].append(src)
    return got


import collections  # noqa: E402  (used by the checks below and the final report)

has_model = incoming("ai_languageModel")
has_memory = incoming("ai_memory")
for n in wf["nodes"]:
    tail = n["type"].split(".")[-1]
    if tail in ("chainLlm", "agent") and not has_model.get(n["name"]):
        errors.append("AI node %r has no language model attached" % n["name"])
    if tail == "agent" and not has_memory.get(n["name"]):
        errors.append("agent %r has no memory attached" % n["name"])

if errors:
    print("VALIDATION FAILED")
    for e in errors:
        print("  -", e)
    sys.exit(1)

with open(OUT, "w", encoding="utf-8") as f:
    json.dump(wf, f, indent=2, ensure_ascii=False)

# --------------------------------------------------------------------- report
import collections

kinds = collections.Counter(n["type"].split(".")[-1] for n in wf["nodes"])
print("wrote %s" % OUT)
print("  deleted %d nodes (Branch 1: %d, WhatsApp senders: %d, AI sub-nodes: %d, gates: %d)"
      % (len(delete), len(branch1), len(wa_senders), len(ai_orphans), len(gates)))
print("  converted: %d Gmail sends -> SMTP, %d Telegram alerts -> email, %d trigger -> IMAP"
      % (converted["gmail"], converted["telegram"], converted["trigger"]))
print("  nodes: %d -> %d" % (152, len(wf["nodes"])))
print("  composition: %s" % ", ".join("%s=%d" % kv for kv in sorted(kinds.items())))
print("  validation: OK (no dangling connections, orphans, or stale references)")
