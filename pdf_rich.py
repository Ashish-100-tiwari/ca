#!/usr/bin/env python3
"""Inline bold, italic and monospace runs on top of the base PDF engine.

The extracted engine draws one font per call, so `**bold**`, `*italic*` and
`code` in prose would come out as literal asterisks and backticks. RichDoc adds
a word-level layout that can change font mid-line: `**...**` becomes
Helvetica-Bold, `*...*` Helvetica-Oblique, and backticks Courier at a slightly
smaller size, which is what makes a table name or a status value readable inside
a sentence.

Markup is stripped rather than rendered in tables, key/value rows and callouts,
where a font change per word would fight the fixed column grid.
"""
import re

from pdf_engine import Doc, ML, CW, INK, ACC2, sw

# **bold**, *italic*, `mono`, or a plain span. Bold is matched before italic so
# the two asterisks of a bold run are never read as an empty italic one, and an
# italic run may neither start nor end on whitespace — without that guard a cron
# line like "*/30 * * * * npm run schedule" reads as italic and loses asterisks.
_TOKEN = re.compile(r"\*\*(.+?)\*\*|\*([^*\s](?:[^*]*[^*\s])?)\*|`(.+?)`")

_FONT_OF_GROUP = {1: "F2", 2: "F3", 3: "F4"}

# Courier is wide; drop it a touch so an inline `identifier` matches the x-height.
MONO_SCALE = 0.92


def _matched(m):
    """(text, font) for whichever alternative matched."""
    for group, font in _FONT_OF_GROUP.items():
        if m.group(group) is not None:
            return m.group(group), font
    raise AssertionError("no markup group matched: %r" % (m.group(0),))


def strip_markup(s):
    """Markup removed, for the fixed-grid blocks that cannot vary font per word."""
    return _TOKEN.sub(lambda m: _matched(m)[0], str(s))


def _segments(s):
    """[(text, font)] over the whole string, splitting on markup."""
    out, pos = [], 0
    for m in _TOKEN.finditer(s):
        if m.start() > pos:
            out.append((s[pos:m.start()], "F1"))
        out.append(_matched(m))
        pos = m.end()
    if pos < len(s):
        out.append((s[pos:], "F1"))
    return out


def _words(s):
    """[(word, font, joined)] — whitespace collapsed, font carried per word.

    `joined` means no whitespace separated this word from the one before it, so
    the two must be laid out and wrapped as a unit: "recorded as `expired`," is
    four words but only three breakable points, because the comma belongs to the
    monospace token. Getting this from `split()` alone is impossible — the space
    that separated two runs lives at the end of the *previous* segment and split
    discards it — so the trailing-whitespace state is carried across segments.

    A run boundary inside a word takes the font of the run the word starts in;
    sub-word kerning is not something this grid can express.
    """
    out, prev_ended_ws = [], True
    for text, font in _segments(s):
        parts = text.split()
        if not parts:
            # A whitespace-only segment still separates the words around it.
            if text and text.isspace():
                prev_ended_ws = True
            continue
        starts_ws = text[:1].isspace()
        for i, w in enumerate(parts):
            joined = i == 0 and bool(out) and not starts_ws and not prev_ended_ws
            out.append((w, font, joined))
        prev_ended_ws = text[-1:].isspace()
    return out


def _measure(word, font, size):
    return sw(word, font, size * MONO_SCALE if font == "F4" else size)


def _clusters(s, size):
    """Words grouped so that `joined` words stay with the word they belong to."""
    out = []
    for word, font, joined in _words(s):
        if joined and out:
            out[-1].append((word, font, True))
        else:
            out.append([(word, font, False)])
    return [(c, sum(_measure(w, f, size) for w, f, _ in c)) for c in out]


def _wrap_runs(s, size, width):
    """[[(word, font, joined)]] — lines that fit `width`, fonts preserved.

    Wrapping is by cluster, not by word, so a trailing `mono` token cannot be
    glued past the right margin.
    """
    lines, cur, cur_w = [], [], 0.0
    space = sw(" ", "F1", size)
    for cluster, cw in _clusters(str(s), size):
        if cur and cur_w + space + cw > width:
            lines.append(cur)
            cur, cur_w = list(cluster), cw
        else:
            cur_w += (space + cw) if cur else cw
            cur.extend(cluster)
    if cur:
        lines.append(cur)
    return lines or [[]]


class RichDoc(Doc):
    """Doc with inline **bold** and `mono` in body text and bullets."""

    def _draw_runs(self, x, y, line, size):
        space = sw(" ", "F1", size)
        for i, (word, font, joined) in enumerate(line):
            if i and not joined:
                x += space
            fsize = size * MONO_SCALE if font == "F4" else size
            self.text(x, y, word, font, fsize, INK)
            x += _measure(word, font, size)

    def body(self, s, size=9.6, color=INK, lead=13.4, indent=0.0):
        # color is honoured only for plain text; a coloured bold run is not needed here.
        if color is not INK:
            return super().body(strip_markup(s), size, color, lead, indent)
        for line in _wrap_runs(str(s), size, CW - indent):
            self.need(lead)
            self._draw_runs(ML + indent, self.y - size, line, size)
            self.y -= lead
        self.y -= 3

    def bullet(self, s, size=9.6, lead=13.0, indent=0.0, marker="•"):
        pad = 11.0
        lines = _wrap_runs(str(s), size, CW - indent - pad)
        for i, line in enumerate(lines):
            self.need(lead)
            if i == 0:
                self.text(ML + indent, self.y - size, marker, "F1", size, ACC2)
            self._draw_runs(ML + indent + pad, self.y - size, line, size)
            self.y -= lead
        self.y -= 1.5

    # --- fixed-grid blocks: strip rather than render
    def table(self, headers, rows, widths, **kw):
        return super().table(
            [strip_markup(h) for h in headers],
            [[strip_markup(c) for c in row] for row in rows],
            widths, **kw,
        )

    def kv(self, key, val, **kw):
        return super().kv(strip_markup(key), strip_markup(val), **kw)

    def callout(self, title, s):
        return super().callout(strip_markup(title), strip_markup(s))

    def h2(self, s):
        return super().h2(strip_markup(s))
