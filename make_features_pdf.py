#!/usr/bin/env python3
"""Generate CA_Firm_Automation_Features.pdf — a feature overview of the n8n workflow.

Pure stdlib: builds the PDF by hand (Helvetica/Courier base-14 fonts, WinAnsi).
Run:  python3 make_features_pdf.py
"""
import zlib

OUT = "CA_Firm_Automation_Features.pdf"

PW, PH = 595.28, 841.89          # A4 portrait, points
ML, MR = 54.0, 54.0
TOP, BOT = 792.0, 62.0
CW = PW - ML - MR                # content width

INK   = (0.10, 0.11, 0.13)
MUTED = (0.42, 0.45, 0.49)
ACC   = (0.09, 0.31, 0.47)       # deep navy
ACC2  = (0.05, 0.52, 0.51)       # teal
RULE  = (0.84, 0.87, 0.90)
TILE  = (0.945, 0.960, 0.972)
WHITE = (1, 1, 1)

# ---------------------------------------------------------------- font metrics
_HELV = (
    "278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 "
    "556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 "
    "1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 "
    "667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 "
    "333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 "
    "556 556 333 500 278 556 500 722 500 500 500 334 260 334 584"
)
_HELVB = (
    "278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 "
    "556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 "
    "975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 "
    "667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 "
    "333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 "
    "611 611 389 556 333 611 556 778 556 556 500 389 280 389 584"
)


def _wtab(spec):
    vals = [int(v) for v in spec.split()]
    return {chr(32 + i): v for i, v in enumerate(vals)}


WIDTHS = {
    "F1": _wtab(_HELV),
    "F2": _wtab(_HELVB),
    "F3": _wtab(_HELV),          # Helvetica-Oblique shares Helvetica widths
    "F4": None,                  # Courier: fixed 600
}


def sw(s, font, size):
    """String width in points."""
    tab = WIDTHS[font]
    if tab is None:
        return 0.6 * size * len(s)
    total = 0
    for ch in s:
        total += tab.get(ch, 556)
    return total * size / 1000.0


def _split_long(word, font, size, width):
    """Break a single word too wide to fit (e.g. LONG_PLACEHOLDER_NAMES)."""
    parts, cur = [], ""
    for ch in word:
        if cur and sw(cur + ch, font, size) > width:
            parts.append(cur)
            cur = ch
        else:
            cur += ch
    if cur:
        parts.append(cur)
    return parts


def wrap(text, font, size, width):
    out = []
    for para in text.split("\n"):
        line = ""
        for w in para.split():
            for piece in (
                [w] if sw(w, font, size) <= width else _split_long(w, font, size, width)
            ):
                cand = piece if not line else line + " " + piece
                if sw(cand, font, size) <= width:
                    line = cand
                else:
                    if line:
                        out.append(line)
                    line = piece
        out.append(line)
    return out


# ------------------------------------------------------------------ pdf writer
def esc(s):
    b = s.encode("cp1252", "replace")
    return b.replace(b"\\", b"\\\\").replace(b"(", b"\\(").replace(b")", b"\\)")


class Doc:
    def __init__(self):
        self.pages = []
        self.buf = None
        self.page_no = 0
        self.y = TOP
        self.running = ""

    # --- primitives
    def new_page(self, header=True):
        self.buf = []
        self.pages.append(self.buf)
        self.page_no += 1
        self.y = TOP
        if header:
            self._chrome()

    def op(self, s):
        self.buf.append(s.encode("ascii"))

    def text(self, x, y, s, font="F1", size=10, color=INK):
        r, g, b = color
        self.buf.append(
            b"BT /%s %.2f Tf %.3f %.3f %.3f rg 1 0 0 1 %.2f %.2f Tm ("
            % (font.encode(), size, r, g, b, x, y)
            + esc(s)
            + b") Tj ET"
        )

    def rect(self, x, y, w, h, color):
        r, g, b = color
        self.op("%.3f %.3f %.3f rg %.2f %.2f %.2f %.2f re f" % (r, g, b, x, y, w, h))

    def line(self, x1, y1, x2, y2, lw=0.7, color=RULE):
        r, g, b = color
        self.op(
            "%.3f %.3f %.3f RG %.2f w %.2f %.2f m %.2f %.2f l S"
            % (r, g, b, lw, x1, y1, x2, y2)
        )

    # --- page furniture
    def _chrome(self):
        self.text(ML, PH - 42, self.running, "F1", 7.5, MUTED)
        self.line(ML, PH - 52, PW - MR, PH - 52, 0.6, RULE)
        self.text(ML, 40, "CA Firm Automation Suite", "F1", 7.5, MUTED)
        num = str(self.page_no)
        self.text(PW - MR - sw(num, "F1", 7.5), 40, num, "F1", 7.5, MUTED)
        self.y = PH - 78

    def need(self, h):
        if self.y - h < BOT:
            self.new_page()

    # --- blocks
    def h1(self, s, kicker=None):
        self.need(76)
        if self.y < TOP - 40:
            self.y -= 14
        if kicker:
            self.text(ML, self.y, kicker.upper(), "F2", 7.6, ACC2)
            self.y -= 13
        for ln in wrap(s, "F2", 17, CW):
            self.text(ML, self.y - 13, ln, "F2", 17, ACC)
            self.y -= 21
        self.y -= 4
        self.line(ML, self.y, ML + 46, self.y, 2.0, ACC2)
        self.y -= 16

    def h2(self, s):
        self.need(44)
        self.y -= 6
        for ln in wrap(s, "F2", 11.5, CW):
            self.text(ML, self.y - 9, ln, "F2", 11.5, INK)
            self.y -= 15
        self.y -= 5

    def body(self, s, size=9.6, color=INK, lead=13.4, indent=0.0):
        for ln in wrap(s, "F1", size, CW - indent):
            self.need(lead)
            self.text(ML + indent, self.y - size, ln, "F1", size, color)
            self.y -= lead
        self.y -= 3

    def bullet(self, s, size=9.6, lead=13.0, indent=0.0, marker="•"):
        pad = 11.0
        lines = wrap(s, "F1", size, CW - indent - pad)
        for i, ln in enumerate(lines):
            self.need(lead)
            if i == 0:
                self.text(ML + indent, self.y - size, marker, "F1", size, ACC2)
            self.text(ML + indent + pad, self.y - size, ln, "F1", size, INK)
            self.y -= lead
        self.y -= 1.5

    def kv(self, key, val, kw=118.0, size=9.4, lead=13.0):
        lines = wrap(val, "F1", size, CW - kw)
        self.need(lead * len(lines))
        self.text(ML, self.y - size, key, "F2", size, ACC)
        for i, ln in enumerate(lines):
            if i:
                self.need(lead)
            self.text(ML + kw, self.y - size, ln, "F1", size, INK)
            self.y -= lead
        self.y -= 2

    def code(self, s, size=8.6):
        lines = s.split("\n")
        h = 8 + len(lines) * 12
        self.need(h + 6)
        self.rect(ML, self.y - h, CW, h, TILE)
        self.rect(ML, self.y - h, 2.2, h, ACC2)
        yy = self.y - 4
        for ln in lines:
            yy -= 12
            self.text(ML + 12, yy, ln, "F4", size, INK)
        self.y -= h + 10

    def callout(self, title, s):
        lines = wrap(s, "F1", 9.2, CW - 26)
        h = 30 + len(lines) * 12.6
        self.need(h + 8)
        self.rect(ML, self.y - h, CW, h, TILE)
        self.rect(ML, self.y - h, 2.6, h, ACC)
        self.text(ML + 13, self.y - 16, title, "F2", 9.4, ACC)
        yy = self.y - 20
        for ln in lines:
            yy -= 12.6
            self.text(ML + 13, yy, ln, "F1", 9.2, INK)
        self.y -= h + 12

    def tiles(self, items, h=48.0, gap=8.0):
        n = len(items)
        w = (CW - gap * (n - 1)) / n
        self.need(h + 10)
        for i, (num, lab) in enumerate(items):
            x = ML + i * (w + gap)
            self.rect(x, self.y - h, w, h, TILE)
            self.rect(x, self.y - h, w, 2.2, ACC2)
            self.text(x + (w - sw(num, "F2", 19)) / 2, self.y - 26, num, "F2", 19, ACC)
            self.text(x + (w - sw(lab, "F1", 7.6)) / 2, self.y - 39, lab, "F1", 7.6, MUTED)
        self.y -= h + 14

    def table(self, headers, rows, widths, size=8.8, pad=6.0, lead=11.4):
        total = sum(widths)
        widths = [w / total * CW for w in widths]

        def draw_header():
            hh = 18.0
            self.need(hh + 24)
            self.rect(ML, self.y - hh, CW, hh, ACC)
            x = ML
            for w, htxt in zip(widths, headers):
                self.text(x + pad, self.y - 12.6, htxt, "F2", size, WHITE)
                x += w
            self.y -= hh

        draw_header()
        for ri, row in enumerate(rows):
            cells = [wrap(str(c), "F1", size, w - 2 * pad) for c, w in zip(row, widths)]
            rh = max(len(c) for c in cells) * lead + 8
            if self.y - rh < BOT:
                self.new_page()
                draw_header()
            if ri % 2 == 0:
                self.rect(ML, self.y - rh, CW, rh, (0.972, 0.980, 0.988))
            x = ML
            for ci, (w, lines) in enumerate(zip(widths, cells)):
                yy = self.y - 4
                fnt = "F2" if ci == 0 else "F1"
                for ln in lines:
                    yy -= lead
                    self.text(x + pad, yy, ln, fnt, size, INK if ci == 0 else INK)
                x += w
            self.y -= rh
            self.line(ML, self.y, PW - MR, self.y, 0.5, RULE)
        self.y -= 12

    # --- output
    def save(self, path):
        objs = []          # list of bytes bodies

        def add(body):
            objs.append(body)
            return len(objs)          # 1-based object number

        font_ids = {}
        for tag, base in (("F1", "Helvetica"), ("F2", "Helvetica-Bold"),
                          ("F3", "Helvetica-Oblique"), ("F4", "Courier")):
            font_ids[tag] = add(
                b"<< /Type /Font /Subtype /Type1 /BaseFont /%s /Encoding /WinAnsiEncoding >>"
                % base.encode()
            )
        res = b"<< /Font << " + b" ".join(
            b"/%s %d 0 R" % (t.encode(), font_ids[t]) for t in ("F1", "F2", "F3", "F4")
        ) + b" >> >>"
        res_id = add(res)

        pages_id = len(objs) + 1
        objs.append(b"")                       # placeholder for /Pages
        page_ids = []
        for content in self.pages:
            raw = b"\n".join(content)
            comp = zlib.compress(raw, 9)
            sid = add(
                b"<< /Length %d /Filter /FlateDecode >>\nstream\n" % len(comp)
                + comp
                + b"\nendstream"
            )
            pid = add(
                b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %.2f %.2f] "
                b"/Resources %d 0 R /Contents %d 0 R >>"
                % (pages_id, PW, PH, res_id, sid)
            )
            page_ids.append(pid)
        objs[pages_id - 1] = (
            b"<< /Type /Pages /Count %d /Kids [%s] >>"
            % (len(page_ids), b" ".join(b"%d 0 R" % p for p in page_ids))
        )
        info_id = add(
            b"<< /Title (CA Firm Automation Suite \\226 Features) "
            b"/Author (CA Firm Automation Suite) /Creator (make_features_pdf.py) >>"
        )
        cat_id = add(b"<< /Type /Catalog /Pages %d 0 R >>" % pages_id)

        out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
        offsets = []
        for i, body in enumerate(objs, start=1):
            offsets.append(len(out))
            out += b"%d 0 obj\n" % i + body + b"\nendobj\n"
        xref = len(out)
        out += b"xref\n0 %d\n" % (len(objs) + 1)
        out += b"0000000000 65535 f \n"
        for off in offsets:
            out += b"%010d 00000 n \n" % off
        out += (
            b"trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n"
            % (len(objs) + 1, cat_id, info_id, xref)
        )
        with open(path, "wb") as f:
            f.write(bytes(out))
        return len(page_ids)


# ===================================================================== content
d = Doc()

# ---- cover
d.new_page(header=False)
d.rect(0, PH - 232, PW, 232, ACC)
d.rect(0, PH - 238, PW, 6, ACC2)
d.text(ML, PH - 92, "CA FIRM AUTOMATION SUITE", "F2", 7.8, (0.62, 0.78, 0.88))
d.text(ML, PH - 132, "Feature Overview", "F2", 30, WHITE)
d.text(ML, PH - 166, "Zero to Pro Automation — one n8n workflow, five use cases,", "F1", 11.4, (0.80, 0.87, 0.93))
d.text(ML, PH - 184, "nine entry points, fully AI-drafted client communication.", "F1", 11.4, (0.80, 0.87, 0.93))
d.text(ML, PH - 214, "August 2026", "F1", 9, (0.66, 0.79, 0.89))

d.y = PH - 276
d.tiles([("152", "WORKFLOW NODES"), ("9", "ENTRY POINTS"),
         ("17", "AI NODES"), ("7", "SHEET TABS"), ("5", "USE CASES")])

d.h2("What it is")
d.body(
    "A single n8n workflow that runs the client-facing operations of a chartered accountancy "
    "practice end to end: enquiry intake, client support, document collection, statutory "
    "deadline reminders, and invoicing. Google Sheets is the database, WhatsApp Cloud API / "
    "Gmail / Telegram are the channels, and a Groq-hosted Llama 3.3 70B model writes every "
    "outbound message so nothing goes out as a canned template."
)
d.body(
    "Nine independent entry points — four webhooks, one Gmail poller and four daily "
    "schedules — feed shared downstream logic, so the same support agent answers on "
    "WhatsApp and over email, and the same follow-up engine chases documents, leads and "
    "unpaid invoices on their own cadences."
)

d.h2("The five use cases")
d.table(
    ["#", "Use case", "Covered by"],
    [
        ["UC1", "Client support Q&A, answered with the client's live compliance, document and invoice status as context",
         "WhatsApp webhook, Gmail trigger"],
        ["UC2", "Document collection: request, receipt detection, and escalating follow-up",
         "Request webhook, WhatsApp media, daily 9:30"],
        ["UC3", "Compliance deadline reminders for GST / ITR / TDS / ROC filings",
         "Daily 9:00"],
        ["UC4", "Lead capture, AI qualification and scoring, then automatic nurture",
         "WhatsApp, website form, email, daily 10:00"],
        ["UC5", "Invoicing: payment confirmation and staged payment reminders",
         "Payment webhook, daily 10:30"],
    ],
    [7, 56, 37],
)

# ---- entry points
d.running = "Entry points"
d.new_page()
d.h1("Entry points", kicker="How work enters the system")
d.body(
    "Each trigger is self-contained: it can be activated, tested and called on its own, and "
    "several triggers share the same downstream AI and Sheets logic."
)
d.table(
    ["Trigger", "Type", "Fires on", "Feeds"],
    [
        ["WhatsApp Incoming Webhook", "Webhook (GET + POST)", "Meta WhatsApp Cloud API delivery", "UC1, UC2, UC4"],
        ["Website Lead Form Webhook", "Webhook (POST)", "Your site's enquiry form submit", "UC4"],
        ["New Client Email Trigger", "Gmail poller", "Unread mail, checked every minute", "UC1, UC4"],
        ["Request Documents Webhook", "Webhook (POST)", "Partner / another system asks for docs", "UC2"],
        ["Payment Confirmation Webhook", "Webhook (POST)", "Payment gateway or manual entry", "UC5"],
        ["Daily 9:00 AM", "Schedule", "Every day", "UC3 compliance reminders"],
        ["Daily 9:30 AM", "Schedule", "Every day", "UC2 document follow-up"],
        ["Daily 10:00 AM", "Schedule", "Every day", "UC4 lead follow-up"],
        ["Daily 10:30 AM", "Schedule", "Every day", "UC5 invoice follow-up"],
        ["Error Trigger", "Workflow-level", "Any uncaught workflow failure", "Error logging + alert"],
    ],
    [30, 20, 30, 22],
)

d.h2("Webhook contracts")
d.body("Each POST endpoint validates its payload before doing any work and answers with an explicit status.", 9.4, MUTED)
d.code(
    "POST /website-lead      { name, phone, email, message, source }\n"
    "POST /request-documents { client_id, compliance_type, documents: [...] }\n"
    "POST /payment-confirm   { invoice_id, amount_paid, payment_date }\n"
    "GET  /whatsapp          hub.challenge verification (token-checked, 403 on mismatch)\n"
    "POST /whatsapp          message payload — ACKed 200 immediately, then routed"
)

# ---- branches
d.running = "Feature branches"
d.new_page()
d.h1("Feature branches", kicker="What each part does")

BRANCHES = [
    ("Branch 1 — WhatsApp incoming router", "UC1 · UC2 · UC4", [
        "Handles Meta's GET verification challenge separately, comparing the verify token and returning 403 on mismatch.",
        "Incoming POSTs are acknowledged with a fast 200 before any processing, so Meta never retries on slow AI calls.",
        "Routes on sender and message type: a known client sending text goes to the AI Support Agent; a known client sending media marks the matching pending document as Received; an unknown number starts lead qualification.",
        "Client lookup is by phone against the Clients tab; the reply is grounded in a context summary built from that client's live compliance, document and invoice rows.",
    ]),
    ("Branch 2 — Website lead form", "UC4", [
        "Accepts the enquiry, validates it, and replies 400 / 200 / 500 so the form can show a real result.",
        "One LLM chain drafts a personalised opening question, a second classifies the enquiry into requirement, business type and urgency.",
        "Sends the opener over both WhatsApp and email, writes the lead to the Leads tab, and raises an alert for urgent leads.",
    ]),
    ("Branch 3 — Email query support", "UC1 · UC4", [
        "Polls Gmail every minute for unread mail and parses sender and body.",
        "Known-client senders get the same AI Support Agent used on WhatsApp, with the same live client context — one behaviour across two channels.",
        "Unknown senders are logged as a new lead and receive an AI-drafted opening reply.",
    ]),
    ("Branch 4 — Request documents", "UC2", [
        "Partner-initiated: any system can POST a client and a list of required documents when a compliance task starts.",
        "Creates one Pending row per document in Documents_Tracker, so follow-up state is tracked per document, not per request.",
        "Sends a single AI-drafted request message listing everything needed, over WhatsApp and email.",
    ]),
    ("Branch 5 — Payment confirmation", "UC5", [
        "Called from a payment gateway webhook (Razorpay, PayU, and similar) or manually for cash and cheque receipts.",
        "Matches and updates the invoice row to Paid, which also stops the reminder ladder in Branch 9.",
        "Sends an AI-drafted thank-you receipt on WhatsApp and email.",
    ]),
    ("Branch 6 — Compliance deadline reminders", "UC3 · daily 9:00", [
        "Reads Compliance_Calendar, computes days until due per client per filing, and only acts on the reminder milestones.",
        "Reminds at 7 days, 3 days and 1 day before, on the due date, and once overdue — with the drafting tone escalating automatically at each stage.",
        "More than 3 days overdue also pings the partner directly on Telegram.",
    ]),
    ("Branch 7 — Document follow-up", "UC2 · daily 9:30", [
        "Picks up any Pending row in Documents_Tracker that has not been followed up for 3 or more days.",
        "Drafts a reminder whose tone escalates with the attempt count, and records the new follow-up date.",
        "From the third follow-up onward, the partner is pinged so a human can intervene.",
    ]),
    ("Branch 8 — Lead follow-up", "UC4 · daily 10:00", [
        "Finds open leads whose scheduled followup_date has arrived and sends an AI-drafted nudge.",
        "Schedules the next attempt three days out, keeping cadence state in the Leads tab.",
        "After four attempts with no movement the lead is auto-set to Cold-Closed, so the loop always terminates.",
    ]),
    ("Branch 9 — Invoice and payment follow-up", "UC5 · daily 10:30", [
        "Skips anything already marked Paid, then buckets every unpaid invoice into a reminder stage by days overdue.",
        "Five stages — 3 days upcoming, due today, 1–7 days, 8–15 days, and beyond 15 days — each with a firmer drafted tone.",
        "Past 15 days the invoice is auto-flagged as escalated and the partner is alerted on Telegram.",
    ]),
]
for title, tag, bullets in BRANCHES:
    d.need(90)
    d.h2(title)
    d.y += 2
    d.text(ML, d.y, tag.upper(), "F2", 7.4, ACC2)
    d.y -= 12
    for b in bullets:
        d.bullet(b)
    d.y -= 4

# ---- escalation
d.running = "Escalation and cadence"
d.new_page()
d.h1("Escalation and cadence", kicker="When the system chases, and when it hands over")
d.body(
    "Every follow-up track has a fixed schedule, an escalating tone, and a defined exit — "
    "either the thing gets done, or a human is pulled in. Nothing chases forever silently."
)
d.table(
    ["Track", "Cadence", "Tone", "Exit / hand-off"],
    [
        ["Compliance reminders", "7d, 3d, 1d before, due date, then overdue",
         "Escalates per stage", "Partner alerted on Telegram past 3 days overdue"],
        ["Document follow-up", "Every 3 days while status is Pending",
         "Escalates by attempt count", "Partner pinged from the 3rd follow-up"],
        ["Lead follow-up", "Next attempt +3 days after each nudge",
         "Escalates by attempt count", "Auto Cold-Closed after 4 attempts"],
        ["Invoice reminders", "3d before, due today, 1–7d, 8–15d, 15d+",
         "Firmer at each stage", "Auto-flagged escalated + partner alert past 15 days"],
    ],
    [20, 30, 20, 30],
)

d.h2("AI layer")
d.kv("Model", "llama-3.3-70b-versatile, served through Groq's OpenAI-compatible endpoint at temperature 0.4, shared by all 17 AI nodes.")
d.kv("Conversational agents", "Three, each with its own window-buffer memory: WhatsApp Support, WhatsApp Lead Qualification, and Email Support.")
d.kv("Grounding", "Before any support reply, code builds a client context summary from live Sheets data — open compliance items, pending documents, unpaid invoices — and passes it into the prompt.")
d.kv("Drafting chains", "Ten single-shot chains write the one-way messages: website lead opener, lead classification, document request, payment thank-you, and the four daily reminder drafts.")
d.kv("Structured output", "Lead qualification returns JSON — requirement, business type, urgency, and a Hot / Warm / Cold score — parsed straight into the Leads tab.")
d.kv("Firm identity", "Your firm name is injected into the drafting prompts, so messages read as coming from the practice rather than from a bot.")

# ---- data + reliability
d.running = "Data model and reliability"
d.new_page()
d.h1("Data model", kicker="Google Sheets as the database")
d.body("Seven tabs in one spreadsheet. Column headers must match the fields each node reads and writes.", 9.4, MUTED)
d.table(
    ["Tab", "Holds", "Nodes"],
    [
        ["Clients", "Client master: name, phone, email, client_id — the lookup that decides client vs. lead", "3"],
        ["Documents_Tracker", "One row per requested document: status, attempt count, last follow-up date", "7"],
        ["Compliance_Calendar", "Per-client, per-filing due dates for GST / ITR / TDS / ROC", "4"],
        ["Leads", "Enquiries with qualification, score, status and next follow-up date", "7"],
        ["Invoices", "Amount, currency, due date, status, reminder count, escalated flag", "4"],
        ["Query_Log", "Every inbound support question and the answer that went out", "2"],
        ["Error_Log", "Failures captured from anywhere in the workflow", "1"],
    ],
    [24, 64, 12],
)

d.h1("Reliability", kicker="What happens when things break")
d.bullet("Every fallible node routes its error output into one shared error-logging chain, which writes a row to Error_Log and alerts the partner on Telegram.")
d.bullet("A workflow-level Error Trigger feeds that same chain as a catch-all, so an uncaught failure anywhere still surfaces.")
d.bullet("Webhooks answer before they work: WhatsApp POSTs get an instant 200 ACK, and the lead, document and payment endpoints return 400 on an invalid payload, 200 on accept, and 500 on a processing failure — twelve explicit responses in total.")
d.bullet("LLM output parsing is defensive: fenced code blocks are stripped, the JSON object is regex-extracted, and a safe default classification is used if parsing still fails, so a malformed model reply never halts a run.")
d.bullet("Follow-up loops are bounded and idempotent-friendly: paid invoices are skipped, reminder milestones fire only on exact stage matches, and leads terminate at four attempts.")
d.bullet("Ten sticky notes on the canvas document each branch, its payload shape and its setup steps inline, next to the nodes they describe.")

d.h2("Node composition")
d.table(
    ["Category", "Nodes", "Detail"],
    [
        ["Logic and shaping", "48", "30 Code nodes, 18 IF branches"],
        ["Google Sheets", "28", "Reads and writes across the 7 tabs"],
        ["Messaging out", "26", "11 HTTP (WhatsApp Cloud API), 9 Gmail, 6 Telegram"],
        ["AI", "17", "3 agents, 3 memories, 10 LLM chains, 1 shared model"],
        ["Triggers", "10", "4 webhooks, 4 schedules, Gmail trigger, Error trigger"],
        ["Webhook responses", "12", "Explicit 200 / 400 / 403 / 500 replies"],
        ["Documentation", "10", "Sticky notes covering all 9 branches plus setup"],
    ],
    [26, 12, 62],
)

# ---- setup
d.running = "Setup"
d.new_page()
d.h1("Setup", kicker="From import to live")
d.h2("1. Configure the workflow file")
d.body(
    "configure.sh does the placeholder substitution for you. Fill in the five values at the top "
    "and run it; it writes a new configured file and leaves the original untouched."
)
d.code(
    "$ bash configure.sh\n"
    "  -> CA_Firm_Automation_n8n_workflow.configured.json"
)
d.bullet("Values are JSON-escaped, so quotes or backslashes in a firm name cannot corrupt the file.")
d.bullet("The result is parsed as JSON before it is written — the script fails loudly rather than producing a broken workflow.")
d.bullet("It reports how many times each placeholder was replaced and warns if any placeholder text survives.")

d.h2("2. Values you provide")
d.table(
    ["Placeholder", "Where to get it"],
    [
        ["GOOGLE_SHEET_ID_CA_FIRM_DB", "The /spreadsheets/d/<ID>/edit segment of your Sheet URL"],
        ["WHATSAPP_PHONE_NUMBER_ID_PLACEHOLDER", "Meta > WhatsApp > API Setup > Phone number ID"],
        ["WHATSAPP_WEBHOOK_VERIFY_TOKEN_PLACEHOLDER", "Any secret string — paste the same one into Meta's webhook config"],
        ["TELEGRAM_PARTNER_CHAT_ID_PLACEHOLDER", "The partner's numeric chat ID, from @userinfobot or getUpdates"],
        ["YOUR_CA_FIRM_NAME_PLACEHOLDER", "Your firm name; appears in every AI-drafted message"],
    ],
    [40, 60],
)

d.h2("3. Credentials to create in n8n")
d.bullet("Google Sheets - CA Firm (OAuth2)")
d.bullet("Gmail - CA Firm (OAuth2)")
d.bullet("WhatsApp Cloud API Token (Header Auth: Authorization = Bearer <token>)")
d.bullet("Telegram - Partner Alerts Bot (bot API token)")
d.bullet("Groq API Key, as an OpenAI-compatible credential — the base URL is already set on the model node")

d.callout(
    "Note on credential IDs",
    "The Groq credential ID is deliberately left untemplated: n8n rewrites credential IDs on "
    "import, so it is re-linked in the editor after importing rather than patched in the file."
)

d.h2("4. Before activating")
d.bullet("Create all seven Sheet tabs with headers matching the columns each node uses — the per-branch sticky notes list them.")
d.bullet("Keep Compliance_Calendar due dates populated per client per filing; Branch 6 has nothing to remind about otherwise.")
d.bullet("Point your website enquiry form at the lead webhook URL, and your payment gateway at the payment webhook URL.")
d.bullet("Add a Gmail filter or label so the email trigger does not fire on internal team mail.")
d.bullet("Confirm the n8n instance timezone — the four daily schedules run against it.")

pages = d.save(OUT)
print("wrote %s (%d pages)" % (OUT, pages))
