/**
 * What stands between the model and a client's inbox.
 *
 * Every test here is a message a firm would have had to apologise for. An invented due date on a
 * GST reminder, a fee quoted to a prospect, a link the firm never gave out, a paragraph explaining
 * that the sender is an AI language model — each of those is a real completion shape, and each one
 * passes every check that is not written down here.
 *
 * The other half is the cleaning, and it is tested just as hard for the opposite reason. A guard
 * that rejects good bodies costs the firm nothing but nicer wording, so it is the cheap failure;
 * but a cleaner that eats a sentence out of the middle of a message sends a *mangled* email, which
 * is the one failure in this file that reaches a client.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_BODY_CHARS, cleanModelBody, extractAmounts, extractDates, vetModelBody,
} from '../../src/ai/guards.ts';

const FACTS = [
  '- Client: Sunrise Traders',
  '- Filing: GSTR-3B',
  '- Period: Aug 2026',
  '- Due date: 2026-09-20',
].join('\n');

const INVOICE_FACTS = [
  '- Client: Sunrise Traders',
  '- Invoice: INV-2026-041',
  '- Amount: INR 11800.00',
  '- Due date: 2026-09-10',
].join('\n');

const vet = (body: string, facts = FACTS, money: 'checked' | 'forbidden' = 'checked') =>
  vetModelBody(body, { text: facts, money });

/** Long enough to clear MIN_BODY_CHARS, so a test is never passing for the wrong reason. */
const pad = (text: string): string => `${text} Please share anything still pending at your end.`;

describe('cleanModelBody', () => {
  it('forgives the four things a model adds no matter what it is told', () => {
    const raw = [
      'Sure, here is the email:',
      '```',
      'Dear Sunrise Traders,',
      '',
      'Your GSTR-3B for Aug 2026 is due on 2026-09-20.',
      '',
      'Regards,',
      'Team Rao & Associates',
      '```',
    ].join('\n');
    assert.equal(cleanModelBody(raw), 'Your GSTR-3B for Aug 2026 is due on 2026-09-20.');
  });

  it('keeps "Thank you for sending the register." — a sentence, not a sign-off', () => {
    const body = 'Thank you for sending the purchase register.\nWe will proceed with the filing.';
    assert.equal(cleanModelBody(body), body);
  });

  it('strips the markdown a model reaches for even when told plain text', () => {
    const cleaned = cleanModelBody(
      'Your **GSTR-3B** is due.\n* Purchase register\n* Sales register',
    );
    assert.equal(cleaned, 'Your GSTR-3B is due.\n- Purchase register\n- Sales register');
  });

  it('does not eat a body that is nothing but a sign-off-shaped sentence', () => {
    // "Best" and "regards" are sign-off words. A body of ordinary prose containing them is not.
    const body = 'We would be grateful for your best estimate of when the register will be ready.';
    assert.equal(cleanModelBody(body), body);
  });

  it('collapses the blank lines it leaves behind rather than shipping a gappy email', () => {
    assert.equal(cleanModelBody('First line.\n\n\n\nSecond line.'), 'First line.\n\nSecond line.');
  });
});

describe('extractDates', () => {
  it('reads the shapes a model writes a due date in', () => {
    for (const written of [
      '2026-09-20', '20/09/2026', '20 September 2026', '20th Sept 2026', 'September 20, 2026',
    ]) {
      const found = extractDates(written);
      assert.equal(
        found.some((t) => t.y === 2026 && t.m === 9 && t.d === 20), true,
        `${written} did not read as 20 Sep 2026: ${JSON.stringify(found)}`,
      );
    }
  });

  it('does not read a financial year or a section number as a date', () => {
    assert.deepEqual(extractDates('FY 2026-27, under Section 44AB, for 15 units'), []);
  });

  it('reads an unqualified numeric date both ways, so either reading can be matched', () => {
    // 09/10/2026 is 9 October to an Indian client and 10 September to an American library. Both
    // readings are kept because accepting either only ever matches a date we supplied ourselves.
    const found = extractDates('09/10/2026');
    assert.equal(found.some((t) => t.m === 10 && t.d === 9), true);
    assert.equal(found.some((t) => t.m === 9 && t.d === 10), true);
  });
});

describe('extractAmounts', () => {
  it('finds money in the shapes an Indian invoice is written in', () => {
    assert.deepEqual(extractAmounts('₹11,800.00'), [11800]);
    assert.deepEqual(extractAmounts('INR 11800.00'), [11800]);
    assert.deepEqual(extractAmounts('Rs. 1,50,000'), [150000]);
  });

  it('does not mistake a day count or a form number for money', () => {
    assert.deepEqual(extractAmounts('3 days overdue after 2 reminders; send Form 16'), []);
  });
});

describe('vetModelBody rejects a claim the facts do not contain', () => {
  it('an invented due date — the failure this whole file exists for', () => {
    const result = vet(pad('Your GSTR-3B for Aug 2026 is due on 30 September 2026.'));
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /date not in the facts/);
  });

  it('accepts the due date it was given, reformatted or not', () => {
    assert.equal(vet(pad('Your GSTR-3B for Aug 2026 is due on 2026-09-20.')).ok, true);
    assert.equal(vet(pad('Your GSTR-3B for Aug 2026 is due on 20 September 2026.')).ok, true);
  });

  it('a month and year from the period, dressed up with a day it was never given', () => {
    // 'Period: Aug 2026' is in the facts. '15 August 2026' is not, and a client would diary it.
    const result = vet(pad('Please send the register before 15 August 2026.'));
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /date not in the facts/);
  });

  it('an amount that is not the invoiced one', () => {
    const result = vet(pad('Invoice INV-2026-041 for INR 18,100.00 is now due.'), INVOICE_FACTS);
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /amount not in the facts/);
  });

  it('an interest rate, which is never in any fact block', () => {
    const result = vet(pad('Late filing attracts interest at 18% per annum.'));
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /rate not in the facts/);
  });

  it('a payment link, because an invented one is phishing sent from the firm\'s own domain', () => {
    const result = vet(pad('Pay at https://pay.raoassociates.example/invoice/041.'), INVOICE_FACTS);
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /link not in the facts/);
  });

  it('an email address the firm never gave out', () => {
    const result = vet(pad('Please write to accounts@rao-associates.example instead.'));
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /email address not in the facts/);
  });
});

describe('vetModelBody and money it must not mention at all', () => {
  const LEAD_FACTS = '- Name given: Anita\n- What they wrote: I need GST registration for my shop.';

  it('refuses a fee quoted to a prospect', () => {
    const result = vet(
      pad('Our fee for GST registration is ₹2,500.'), LEAD_FACTS, 'forbidden',
    );
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /money|figure|fee/);
  });

  it('refuses a bare figure in a fee sentence even with no currency on it', () => {
    const result = vet(
      pad('Registration is usually charged at 2500 depending on your turnover.'),
      LEAD_FACTS, 'forbidden',
    );
    assert.equal(result.ok, false);
  });

  it('still allows the honest answer, which is that fees depend on scope', () => {
    const result = vet(
      pad('Our fees depend on the scope of work, which a CA will discuss with you.'),
      LEAD_FACTS, 'forbidden',
    );
    assert.equal(result.ok, true, JSON.stringify(result));
  });
});

describe('vetModelBody rejects a body that is not an email', () => {
  const cases: [string, string, RegExp][] = [
    [
      'a model explaining what it is',
      pad('As an AI language model I have prepared the following reminder.'),
      /self-reference/,
    ],
    [
      'a model refusing',
      pad('I cannot help with tax matters, but here is a general note.'),
      /refusal/,
    ],
    [
      'an unrendered placeholder',
      pad('Dear {{client_name}}, your filing is pending.'),
      /placeholder/,
    ],
    [
      'a square-bracket placeholder a human would have to fill in',
      pad('Please send the [insert document name] at the earliest.'),
      /placeholder/,
    ],
    [
      'a quoted thread pasted back at us',
      pad('Noted.\n> Your GSTR-3B is due on 2026-09-20.'),
      /quoted message/,
    ],
    [
      // A leading one is cleaned away; this is the one that survives cleaning, which is why the
      // shape check has to repeat a test the cleaner appears to have already handled.
      'a whole second email pasted below the first',
      'Please find the reminder below, and let us know if anything is unclear.\n\n'
        + 'Subject: GSTR-3B for Aug 2026\n\nYour filing is pending.',
      /header inside the body/,
    ],
  ];

  for (const [name, body, reason] of cases) {
    it(name, () => {
      const result = vet(body);
      assert.equal(result.ok, false, `${name} was accepted`);
      assert.match((result as { reason: string }).reason, reason);
    });
  }

  it('too short to be a message', () => {
    const result = vet('Due soon.');
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /too short/);
  });

  it('an essay, which is not the few lines that were asked for', () => {
    const result = vet('We will proceed with the filing shortly. '.repeat(60));
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /too long/);
    assert.equal(MAX_BODY_CHARS < 2_000, true, 'the cap should stay tight enough to matter');
  });

  it('an empty completion, which a rate-limited provider will happily return with a 200', () => {
    const result = vet('```\n```');
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /empty after cleaning/);
  });
});

describe('vetModelBody on a good body', () => {
  it('returns the cleaned text, not the raw text, so what is checked is what is sent', () => {
    const raw = 'Here is the draft:\n\nYour **GSTR-3B** for Aug 2026 is due on 2026-09-20. '
      + 'Please send the purchase register.\n\nRegards,\nTeam Rao & Associates';
    const result = vet(raw);
    assert.equal(result.ok, true, JSON.stringify(result));
    const body = (result as { body: string }).body;
    assert.equal(body.includes('**'), false);
    assert.equal(body.includes('Here is the draft'), false);
    assert.equal(body.includes('Team Rao'), false);
    assert.match(body, /^Your GSTR-3B for Aug 2026 is due on 2026-09-20\./);
  });
});
