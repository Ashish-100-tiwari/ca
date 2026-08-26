/**
 * The pure half of the quota module: how a send failure is classified.
 *
 * The reservation and rate-limit queries need a database and are covered in
 * test/integration/emailSend.test.ts. What is here is the pair of predicates that decide
 * whether a slot is handed back and whether the message is tried again — the place where an
 * error's classification turns into either a duplicate reminder or a lost one.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CONTACT_HOURLY_LIMIT, isRefundableSendError, isRetryableSendError, reserveSendSlot,
} from '../../src/email/quota.ts';
import type { Tx } from '../../src/db/client.ts';

/** A Nodemailer-shaped error. */
const smtpError = (code: string, responseCode?: number): Error =>
  Object.assign(new Error(`simulated ${code}`), { code, responseCode });

describe('failures where the server told us it delivered nothing', () => {
  it('refunds the slot and, where sensible, retries', () => {
    for (const code of ['ECONNECTION', 'EDNS', 'EMESSAGE']) {
      assert.equal(isRefundableSendError(smtpError(code)), true, code);
      assert.equal(isRetryableSendError(smtpError(code)), true, code);
    }
  });

  it('refunds but does not retry a refused authentication', () => {
    // Retrying an EAUTH sends the same wrong credential at Google again, which is a count
    // they keep. The app password has to be fixed by a human first.
    const err = smtpError('EAUTH');
    assert.equal(isRefundableSendError(err), true);
    assert.equal(isRetryableSendError(err), false);
  });

  it('refunds but does not retry a rejected envelope', () => {
    // A rejected recipient rejects the same way tonight.
    const err = smtpError('EENVELOPE');
    assert.equal(isRefundableSendError(err), true);
    assert.equal(isRetryableSendError(err), false);
  });

  it('treats any SMTP reply code as decisive, even an unfamiliar one', () => {
    // A reply code *is* the server saying what it did, so it outranks the code table.
    assert.equal(isRefundableSendError(smtpError('EWHATEVER', 451)), true);
    assert.equal(isRetryableSendError(smtpError('EWHATEVER', 451)), true, '4xx clears');
    assert.equal(isRefundableSendError(smtpError('EWHATEVER', 550)), true);
    assert.equal(isRetryableSendError(smtpError('EWHATEVER', 550)), false, '5xx is settled');
  });
});

describe('failures where the outcome is unknown', () => {
  it('does not refund a timeout or a broken socket', () => {
    // The asymmetry that decides the default: refunding a slot that Gmail actually spent
    // lets us walk past a limit we cannot see and get the account throttled, while keeping
    // one we did not spend costs a single send out of a few hundred.
    for (const code of ['ETIMEDOUT', 'ESOCKET']) {
      assert.equal(isRefundableSendError(smtpError(code)), false, code);
    }
  });

  it('does not refund an error with no code at all', () => {
    assert.equal(isRefundableSendError(new Error('something broke')), false);
  });

  it('does not refund a thrown non-object', () => {
    for (const thrown of [undefined, null, 'a string', 42]) {
      assert.equal(isRefundableSendError(thrown), false, JSON.stringify(thrown));
    }
  });

  it('is never retried, because refundable is the gate on retrying', () => {
    // isRetryableSendError alone says a timeout is worth another go; send.ts requires
    // BOTH predicates, so an unprovable failure is failed rather than deferred. This test
    // pins the pairing: if either half changes, a duplicate reminder becomes possible.
    const timeout = smtpError('ETIMEDOUT');
    assert.equal(isRetryableSendError(timeout), true, 'transient in isolation');
    assert.equal(
      isRefundableSendError(timeout) && isRetryableSendError(timeout),
      false,
      'but not retried, because nothing proved it was undelivered',
    );
  });

  it('treats a 4xx below 500 as refundable, since 4xx is still a refusal', () => {
    assert.equal(isRefundableSendError(smtpError('EMESSAGE', 421)), true);
  });

  it('ignores a non-numeric responseCode rather than trusting it', () => {
    const err = Object.assign(new Error('x'), { responseCode: '550' });
    assert.equal(isRefundableSendError(err), false);
  });
});

describe('the cap boundaries that need no database', () => {
  // A dummy: both paths below return or throw before touching the transaction.
  const noTx = null as unknown as Tx;

  it('refuses a cap that is not a non-negative integer', async () => {
    for (const cap of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () => reserveSendSlot(noTx, 'tenant', '2026-08-24', cap),
        /non-negative integer/,
        String(cap),
      );
    }
  });

  it('reports no room for a cap of zero without writing a quota row', async () => {
    // Sending switched off for this tenant. Handled before the SQL because ON CONFLICT only
    // fires on the second call, so the INSERT would otherwise hand out a first slot.
    const r = await reserveSendSlot(noTx, 'tenant', '2026-08-24', 0);
    assert.deepEqual(r, { reserved: false, used: 0, cap: 0 });
  });
});

describe('the per-contact limit', () => {
  it('is loose enough for real traffic and tight enough to stop a loop', () => {
    // Three separate questions in ten minutes deserve three answers; a loop sends four
    // hundred, not four.
    assert.equal(CONTACT_HOURLY_LIMIT, 3);
  });
});
