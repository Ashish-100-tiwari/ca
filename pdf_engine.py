#!/usr/bin/env python3
"""Pure-stdlib PDF engine, extracted verbatim from make_features_pdf.py.

Helvetica/Courier base-14 fonts, WinAnsi. Doc gives h1/h2/body/bullet/kv/code/
callout/tiles/table over a fixed A4 grid. Shared so a second document does not
mean a second copy of the writer.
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
