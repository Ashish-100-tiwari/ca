#!/usr/bin/env bash
# Fill in the values below, then run:  bash configure.sh
# Writes CA_Firm_Automation_email_only.configured.json (the template is left untouched).
#
#   bash configure.sh --dry-run   validate and report, write nothing
#
# Email-only edition: no WhatsApp, no Telegram, no paid licence.
set -euo pipefail

# ---- FILL THESE IN ------------------------------------------------------------
GOOGLE_SHEET_ID=""   # from the Sheet URL: /spreadsheets/d/<THIS_PART>/edit
FIRM_EMAIL=""        # the firm mailbox that sends and receives, e.g. office@sharmaca.in
PARTNER_EMAIL=""     # where escalation alerts go; may be the same as FIRM_EMAIL
FIRM_NAME=""         # e.g. "Sharma & Associates" — appears in messages and the From name
# ------------------------------------------------------------------------------

SRC="CA_Firm_Automation_email_only.json"
OUT="CA_Firm_Automation_email_only.configured.json"

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    *) echo "error: unknown argument '$arg' (only --dry-run is supported)" >&2; exit 2 ;;
  esac
done

[[ -f "$SRC" ]] || { echo "error: $SRC not found — run build_email_only.py first." >&2; exit 1; }

for v in GOOGLE_SHEET_ID FIRM_EMAIL PARTNER_EMAIL FIRM_NAME; do
  if [[ -z "${!v}" ]]; then
    echo "error: $v is empty — fill it in at the top of this script." >&2
    exit 1
  fi
done

# Catch the mistakes that are painful to debug after import, not before.
email_re='^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
[[ "$FIRM_EMAIL"    =~ $email_re ]] || { echo "error: FIRM_EMAIL '$FIRM_EMAIL' is not an email address." >&2; exit 1; }
[[ "$PARTNER_EMAIL" =~ $email_re ]] || { echo "error: PARTNER_EMAIL '$PARTNER_EMAIL' is not an email address." >&2; exit 1; }
if [[ "$GOOGLE_SHEET_ID" == *"/"* || "$GOOGLE_SHEET_ID" == *"docs.google.com"* ]]; then
  echo "error: GOOGLE_SHEET_ID looks like a URL — paste only the id between /d/ and /edit." >&2
  exit 1
fi
if [[ "$FIRM_NAME" == *'"'* || "$FIRM_NAME" == *'<'* || "$FIRM_NAME" == *'>'* ]]; then
  echo "error: FIRM_NAME must not contain quotes or angle brackets (it becomes the From name)." >&2
  exit 1
fi

# JSON-escape each value so quotes/backslashes in e.g. a firm name can't corrupt the file.
esc() { printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read())[1:-1])'; }

python3 - "$SRC" "$OUT" "$DRY_RUN" \
  "$(esc "$GOOGLE_SHEET_ID")" \
  "$(esc "$FIRM_EMAIL")" \
  "$(esc "$PARTNER_EMAIL")" \
  "$(esc "$FIRM_NAME")" <<'PY'
import json, sys

src, out, dry, sheet, firm_email, partner_email, firm = sys.argv[1:8]
dry = dry == '1'

with open(src, encoding='utf-8') as f:
    text = f.read()

# SMTP_CRED_ID / IMAP_CRED_ID / GROQ_CRED_ID are deliberately not replaced —
# n8n rewrites credential ids on import and you re-link them in the editor.
replacements = {
    'GOOGLE_SHEET_ID_CA_FIRM_DB':  sheet,
    'FIRM_EMAIL_PLACEHOLDER':      firm_email,
    'PARTNER_EMAIL_PLACEHOLDER':   partner_email,
    'YOUR_CA_FIRM_NAME_PLACEHOLDER': firm,
}

missing = [p for p in replacements if p not in text]
if missing:
    print('error: template is missing expected placeholders: %s' % missing, file=sys.stderr)
    sys.exit(1)

for placeholder, value in replacements.items():
    count = text.count(placeholder)
    text = text.replace(placeholder, value)
    print(f'  {placeholder}: {count} replaced')

json.loads(text)  # fail loudly rather than writing a broken workflow

retired = ['WHATSAPP', 'TELEGRAM', 'graph.facebook.com']
leftover = [p for p in ('PLACEHOLDER', *retired) if p in text]

if dry:
    print('\ndry run: nothing written')
else:
    with open(out, 'w', encoding='utf-8') as f:
        f.write(text)
    print(f'\nwrote {out}')

if leftover:
    print(f'warning: still contains {leftover} — grep the file before importing')
else:
    print('no placeholders or retired channel references remain')
PY
