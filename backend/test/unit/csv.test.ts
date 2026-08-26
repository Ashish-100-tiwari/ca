import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCsv } from '../../src/importer/csv.ts';

describe('parseCsv', () => {
  it('reads a plain file', () => {
    const { headers, rows } = parseCsv('a,b\n1,2\n3,4\n');
    assert.deepEqual(headers, ['a', 'b']);
    assert.deepEqual(rows, [{ a: '1', b: '2' }, { a: '3', b: '4' }]);
  });

  it('keeps commas inside quoted fields — the notes column is full of them', () => {
    const { rows } = parseCsv('name,notes\nSharma,"GST, TDS and ITR"\n');
    assert.equal(rows[0]!['notes'], 'GST, TDS and ITR');
  });

  it('keeps newlines inside quoted fields — pasted email bodies contain them', () => {
    const { rows } = parseCsv('name,notes\nSharma,"line one\nline two"\n');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!['notes'], 'line one\nline two');
  });

  it('unescapes doubled quotes', () => {
    const { rows } = parseCsv('a\n"he said ""no"""\n');
    assert.equal(rows[0]!['a'], 'he said "no"');
  });

  it('handles CRLF line endings', () => {
    const { rows } = parseCsv('a,b\r\n1,2\r\n');
    assert.deepEqual(rows, [{ a: '1', b: '2' }]);
  });

  it('strips a BOM so the first header is not "\\ufeffclient_id"', () => {
    const { headers } = parseCsv('﻿client_id,name\nCL-1,X\n');
    assert.deepEqual(headers, ['client_id', 'name']);
  });

  it('drops blank rows instead of importing empty records', () => {
    const { rows } = parseCsv('a,b\n1,2\n\n,\n3,4\n');
    assert.deepEqual(rows, [{ a: '1', b: '2' }, { a: '3', b: '4' }]);
  });

  it('tolerates a short row', () => {
    const { rows } = parseCsv('a,b,c\n1,2\n');
    assert.deepEqual(rows[0], { a: '1', b: '2', c: '' });
  });

  it('trims surrounding whitespace on values and headers', () => {
    const { rows, headers } = parseCsv(' a , b \n 1 , 2 \n');
    assert.deepEqual(headers, ['a', 'b']);
    assert.deepEqual(rows[0], { a: '1', b: '2' });
  });

  it('reports source line numbers, counting the newlines inside quoted fields', () => {
    const { rows, lines } = parseCsv('a,b\n1,"x\ny"\n2,z\n');
    assert.equal(rows.length, 2);
    assert.deepEqual(lines, [2, 4]);
  });

  it('handles a file with no trailing newline', () => {
    const { rows } = parseCsv('a,b\n1,2');
    assert.deepEqual(rows, [{ a: '1', b: '2' }]);
  });

  it('returns nothing for an empty file rather than throwing', () => {
    assert.deepEqual(parseCsv(''), { headers: [], rows: [], lines: [] });
  });

  it('refuses a file with an unterminated quote instead of silently truncating', () => {
    assert.throws(() => parseCsv('a,b\n1,"oops\n'), /unterminated quoted field/);
  });
});
