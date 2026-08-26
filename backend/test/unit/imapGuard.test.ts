/**
 * The `N:*` guard in imap.ts.
 *
 * This is the only logic in the IMAP adapter, and it is there because of a protocol behaviour
 * that looks like a bug in someone else's server the first time you meet it: a `N:*` range
 * never comes back empty. Every case below is something a real IMAP server does.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { onlyNewerThan } from '../../src/email/imap.ts';

type Row = { uid: number; source?: Buffer | undefined };

/** Stands in for ImapFlow's `fetch()` — an async iterable of rows, in server order. */
async function* server(...rows: Row[]): AsyncIterable<Row> {
  for (const row of rows) yield row;
}

const body = (s: string): Buffer => Buffer.from(s, 'utf8');

const collect = async (
  it: AsyncIterable<{ uid: number; source: Buffer }>,
): Promise<Array<{ uid: number; text: string }>> => {
  const out: Array<{ uid: number; text: string }> = [];
  for await (const m of it) out.push({ uid: m.uid, text: m.source.toString('utf8') });
  return out;
};

describe('the IMAP N:* guard', () => {
  it('drops the last message a server hands back for an empty range', async () => {
    // The trap itself. Cursor at 412, nothing new, and `413:*` returns UID 412 — the newest
    // message in the mailbox — rather than nothing. Without the guard this is re-fetched and
    // re-parsed on every poll for as long as the mailbox stays quiet.
    const out = await collect(onlyNewerThan(412, 200, server({ uid: 412, source: body('old') })));
    assert.deepEqual(out, [], 'an idle mailbox must yield nothing at all');
  });

  it('yields only what is genuinely newer than the cursor', async () => {
    const out = await collect(onlyNewerThan(100, 200, server(
      { uid: 100, source: body('at the cursor') },
      { uid: 101, source: body('one past') },
      { uid: 250, source: body('well past') },
    )));
    assert.deepEqual(out, [
      { uid: 101, text: 'one past' },
      { uid: 250, text: 'well past' },
    ], 'the cursor is exclusive: UID 100 has already been ingested');
  });

  it('yields everything on a first poll, where the cursor is zero', async () => {
    const out = await collect(onlyNewerThan(0, 200, server(
      { uid: 1, source: body('a') },
      { uid: 2, source: body('b') },
    )));
    assert.equal(out.length, 2);
  });

  it('skips a row whose body did not come back', async () => {
    // A partial fetch response. Recording an empty message would be worse than skipping it:
    // the message id would dedupe away and the real body would never be read.
    const out = await collect(onlyNewerThan(0, 200, server(
      { uid: 1, source: undefined },
      { uid: 2, source: body('has a body') },
    )));
    assert.deepEqual(out, [{ uid: 2, text: 'has a body' }]);
  });

  it('stops at the batch size, leaving the rest for the next poll', async () => {
    const out = await collect(onlyNewerThan(0, 2, server(
      { uid: 1, source: body('a') },
      { uid: 2, source: body('b') },
      { uid: 3, source: body('c') },
    )));
    assert.deepEqual(out.map((m) => m.uid), [1, 2], 'a poll is bounded; a mailbox is not');
  });

  it('does not count a skipped row against the batch size', async () => {
    // Otherwise a mailbox whose first 200 rows are all at or below the cursor — exactly what
    // a UIDVALIDITY reset produces — would return nothing and never advance.
    const out = await collect(onlyNewerThan(5, 2, server(
      { uid: 1, source: body('renumbered') },
      { uid: 2, source: body('renumbered') },
      { uid: 6, source: body('new') },
      { uid: 7, source: body('new') },
      { uid: 8, source: body('next time') },
    )));
    assert.deepEqual(out.map((m) => m.uid), [6, 7]);
  });

  it('stops consuming the server as soon as the batch is full', async () => {
    // Laziness is the point of the generator: the caller stops, so the fetch stops, so the
    // remaining bodies are never pulled over the wire.
    let produced = 0;
    async function* counted(): AsyncIterable<Row> {
      for (let uid = 1; uid <= 100; uid++) {
        produced++;
        yield { uid, source: body(`m${uid}`) };
      }
    }
    const out = await collect(onlyNewerThan(0, 3, counted()));
    assert.equal(out.length, 3);
    assert.equal(produced, 3, 'a bounded poll must not drag the whole mailbox across first');
  });
});
