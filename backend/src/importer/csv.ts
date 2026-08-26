/**
 * RFC 4180 CSV reader, ~60 lines and no dependency.
 *
 * A regex or a `split(',')` is not adequate for this input: these files come out of
 * Google Sheets and a CA firm's `notes` column routinely contains commas, quoted
 * passages and hard line breaks from a pasted email. Getting that wrong shifts every
 * later column by one, which imports a phone number into an email field — a silent,
 * plausible-looking corruption. So the parser is a proper state machine.
 */

export type Row = Record<string, string>;

export type ParsedCsv = {
  headers: string[];
  rows: Row[];
  /** 1-based line number in the source file for each row, for error messages. */
  lines: number[];
};

function splitRecords(input: string): { cells: string[][]; startLines: number[] } {
  const cells: string[][] = [];
  const startLines: number[] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let recordStartLine = 1;
  let sawAny = false;

  // Excel and Sheets both prepend a BOM often enough that stripping it is not optional.
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;

  const endField = () => {
    record.push(field);
    field = '';
    sawAny = true;
  };
  const endRecord = () => {
    endField();
    cells.push(record);
    startLines.push(recordStartLine);
    record = [];
    sawAny = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }   // escaped quote
        else inQuotes = false;
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }
    switch (ch) {
      case '"':
        inQuotes = true;
        break;
      case ',':
        endField();
        break;
      case '\r':
        if (text[i + 1] === '\n') i++;
        line++;
        endRecord();
        recordStartLine = line;
        break;
      case '\n':
        line++;
        endRecord();
        recordStartLine = line;
        break;
      default:
        field += ch;
    }
  }
  if (inQuotes) throw new Error(`unterminated quoted field starting near line ${recordStartLine}`);
  if (field !== '' || record.length > 0 || sawAny) endRecord();

  return { cells, startLines };
}

/**
 * Parses to objects keyed by header. Blank rows are dropped rather than imported as a
 * row of empty strings — Sheets exports are full of them.
 */
export function parseCsv(input: string): ParsedCsv {
  const { cells, startLines } = splitRecords(input);
  const headerCells = cells[0];
  if (!headerCells) return { headers: [], rows: [], lines: [] };

  const headers = headerCells.map((h) => h.trim());
  const rows: Row[] = [];
  const lines: number[] = [];

  for (let r = 1; r < cells.length; r++) {
    const values = cells[r]!;
    if (values.every((v) => v.trim() === '')) continue;
    const row: Row = {};
    headers.forEach((header, c) => {
      if (header) row[header] = (values[c] ?? '').trim();
    });
    rows.push(row);
    lines.push(startLines[r] ?? r + 1);
  }

  return { headers, rows, lines };
}
