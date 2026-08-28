/**
 * The parser that made "STRICT JSON only" survivable.
 *
 * Phase 0 asked the model for strict JSON and got ```json fences, a sentence of preamble, a nested
 * wrapper object, and occasionally a paragraph explaining the classification. Every case in this
 * file is one of those shapes, and every one of them has to end in either a usable answer or
 * Unclear/unclear — never a throw, because classification runs inside the loop that creates a lead
 * and a lead the firm loses is worse than a lead whose requirement nobody read.
 *
 * The two normalisers are tested through the parser rather than directly, which is how the rest of
 * the system reaches them: `leads.urgency` is treated as an enum by everything downstream, and the
 * only thing standing between "quite urgent, they mentioned a deadline" and that column is here.
 * Which is also why one test here names the four permitted words rather than trusting the type: a
 * closed vocabulary the compiler agrees with is still wrong if the database disagrees, and it was
 * — the classifier answered 'High' at a column that takes 'high'. See migrations/0006.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FALLBACK_CLASSIFICATION, classifyLead, isRetryableAiError, parseClassification,
} from '../../src/ai/classify.ts';
import { AiError } from '../../src/ai/provider.ts';
import type { CompletionRequest, Completer } from '../../src/ai/provider.ts';

/** A model that says one thing, and records what it was asked. */
const saying = (text: string): Completer & { seen: CompletionRequest[] } => {
  const seen: CompletionRequest[] = [];
  return {
    model: 'fake-1',
    seen,
    async complete(req: CompletionRequest) {
      seen.push(req);
      return { text, model: 'fake-1', promptTokens: 40, completionTokens: 12 };
    },
  };
};

const failing = (err: unknown): Completer => ({
  model: 'fake-1',
  complete: () => Promise.reject(err),
});

describe('parseClassification on the shapes a model actually returns', () => {
  it('bare JSON, which is what was asked for', () => {
    assert.deepEqual(
      parseClassification('{"requirement": "GST Registration", "urgency": "High"}'),
      { requirement: 'GST Registration', urgency: 'high' },
    );
  });

  it('fenced JSON, which is what usually arrives', () => {
    const raw = '```json\n{"requirement": "ITR Filing", "urgency": "Medium"}\n```';
    assert.deepEqual(
      parseClassification(raw), { requirement: 'ITR Filing', urgency: 'medium' },
    );
  });

  it('JSON with prose on both sides of it', () => {
    const raw = 'Sure! Here is the classification:\n\n'
      + '{"requirement": "Company Incorporation", "urgency": "Low"}\n\n'
      + 'Let me know if you would like me to explain.';
    assert.deepEqual(
      parseClassification(raw), { requirement: 'Company Incorporation', urgency: 'low' },
    );
  });

  it('the answer nested one level down, under any of the three wrappers models use', () => {
    for (const wrapper of ['classification', 'result', 'output']) {
      const raw = `{"${wrapper}": {"requirement": "Tax Audit", "urgency": "High"}}`;
      assert.deepEqual(
        parseClassification(raw), { requirement: 'Tax Audit', urgency: 'high' }, wrapper,
      );
    }
  });

  it('prefers the top level when the answer is there, wrapper or not', () => {
    const raw = '{"requirement": "Bookkeeping", "urgency": "Low", "result": {"urgency": "High"}}';
    assert.deepEqual(parseClassification(raw), { requirement: 'Bookkeeping', urgency: 'low' });
  });

  it('a one-element array, which the second defence recovers rather than shrugging at', () => {
    // Not designed for, but worth pinning: the object test rejects the array, and then the greedy
    // brace match pulls the object out of it. A model that wraps its answer in a list gets the
    // same answer as one that does not, which is the outcome to want.
    assert.deepEqual(
      parseClassification('[{"requirement": "GST Registration", "urgency": "High"}]'),
      { requirement: 'GST Registration', urgency: 'high' },
    );
  });
});

describe('parseClassification never throws, whatever it is handed', () => {
  const rubbish = [
    ['an empty response', ''],
    ['only fences', '```json\n```'],
    ['a sentence', 'This enquiry appears to be about GST registration and seems urgent.'],
    ['the word null', 'null'],
    [
      'a list of two classifications, where there is no answer to pick',
      '[{"requirement": "GST Registration", "urgency": "High"},'
        + ' {"requirement": "ITR Filing", "urgency": "Low"}]',
    ],
    ['a number', '7'],
    ['a truncated object', '{"requirement": "GST Registrat'],
    ['braces containing no JSON', 'The answer is { not json } as such.'],
    ['a trailing comma, which most models emit eventually', '{"urgency": "High",}'],
  ] as const;

  for (const [name, raw] of rubbish) {
    it(`${name} becomes Unclear/unclear`, () => {
      assert.deepEqual(parseClassification(raw), FALLBACK_CLASSIFICATION);
    });
  }

  it('a valid object with the fields missing is Unclear too, not undefined', () => {
    assert.deepEqual(parseClassification('{"confidence": 0.8}'), FALLBACK_CLASSIFICATION);
  });
});

describe('urgency is one of four words, because a column is sorted on it', () => {
  const urgency = (value: string): string =>
    parseClassification(JSON.stringify({ requirement: 'ITR Filing', urgency: value })).urgency;

  it('reads the model\'s embellishments back to the enum', () => {
    assert.equal(urgency('High'), 'high');
    assert.equal(urgency('high - they mentioned a deadline'), 'high');
    assert.equal(urgency('urgent'), 'high');
    assert.equal(urgency('  MEDIUM  '), 'medium');
    assert.equal(urgency('med'), 'medium');
    assert.equal(urgency('low priority'), 'low');
  });

  it('refuses to guess at anything else', () => {
    for (const value of ['quite urgent', 'critical', 'P1', '', 'Unclear']) {
      assert.equal(urgency(value), 'unclear', value);
    }
  });

  it('answers only in the words leads_urgency_check permits', () => {
    // Not a restatement of the type. The type said one thing and the CHECK constraint another for
    // the whole of Phase 4's first cut, so every classification the pass attempted was rejected by
    // Postgres and swallowed as an unreadable lead. These four strings are the migration's.
    const permitted = new Set(['low', 'medium', 'high', 'unclear']);
    const answers = [
      'High', 'high - they mentioned a deadline', 'urgent', '  MEDIUM  ', 'med', 'low priority',
      'Unclear', 'quite urgent', 'critical', 'P1', '',
    ];
    for (const value of answers) assert.equal(permitted.has(urgency(value)), true, value);
  });

  it('does not let a non-string through into the enum', () => {
    assert.equal(parseClassification('{"requirement": "ITR", "urgency": 3}').urgency, 'unclear');
    assert.equal(parseClassification('{"requirement": "ITR", "urgency": null}').urgency, 'unclear');
  });
});

describe('requirement stays free text, but stays a label', () => {
  const requirement = (value: unknown): string =>
    parseClassification(JSON.stringify({ requirement: value, urgency: 'Low' })).requirement;

  it('keeps the long tail of Indian practice that an enum would file under Other', () => {
    assert.equal(requirement('15CA/15CB certificate'), '15CA/15CB certificate');
    assert.equal(requirement('DIR-3 KYC'), 'DIR-3 KYC');
  });

  it('flattens the newlines that would break a one-line list in a dashboard', () => {
    assert.equal(
      requirement('GST Registration\nand ITR   Filing'), 'GST Registration and ITR Filing',
    );
  });

  it('truncates an explanation to a label', () => {
    const long = requirement('GST Registration '.repeat(20));
    assert.equal(long.length, 120);
  });

  it('falls back rather than storing an empty label', () => {
    assert.equal(requirement('   '), 'Unclear');
    assert.equal(requirement(42), 'Unclear');
  });
});

describe('classifyLead', () => {
  it('asks at temperature 0, because the same enquiry twice is not meant to vary', async () => {
    const model = saying('{"requirement": "GST Registration", "urgency": "High"}');
    const result = await classifyLead(model, 'I need GST registration for my shop.');
    assert.deepEqual(result, { requirement: 'GST Registration', urgency: 'high' });

    const req = model.seen[0];
    assert.notEqual(req, undefined);
    assert.equal(req!.temperature, 0);
    assert.equal(req!.maxTokens, 120);
    assert.equal(req!.messages.length, 2);
    assert.match(req!.messages[1]!.content, /I need GST registration for my shop\./);
  });

  it('sends the enquiry and nothing about the firm, since this is not a client-facing call',
    async () => {
      const model = saying('{"requirement": "Other", "urgency": "Low"}');
      await classifyLead(model, 'hello');
      assert.equal(model.seen[0]!.messages[0]!.role, 'system');
      assert.match(model.seen[0]!.messages[0]!.content, /STRICT JSON/);
    });

  it('lets a rubbish completion become Unclear rather than a failed lead', async () => {
    const result = await classifyLead(saying('I think this is about GST.'), 'anything');
    assert.deepEqual(result, FALLBACK_CLASSIFICATION);
  });

  it('lets a provider failure out, so the caller can refund the call and try next pass',
    async () => {
      const err = new AiError('429 rate limited', { retryable: true, refundable: true });
      await assert.rejects(() => classifyLead(failing(err), 'anything'), /rate limited/);
    });
});

describe('isRetryableAiError', () => {
  it('is true only for a model failure that is worth another pass', () => {
    assert.equal(
      isRetryableAiError(new AiError('503', { retryable: true, refundable: true })), true,
    );
    assert.equal(
      isRetryableAiError(new AiError('400 bad request', { retryable: false, refundable: true })),
      false,
    );
  });

  it('is false for anything that is not an AiError, including a lookalike', () => {
    assert.equal(isRetryableAiError(new Error('ECONNRESET')), false);
    assert.equal(isRetryableAiError({ retryable: true }), false);
    assert.equal(isRetryableAiError(null), false);
    assert.equal(isRetryableAiError('429'), false);
  });
});
