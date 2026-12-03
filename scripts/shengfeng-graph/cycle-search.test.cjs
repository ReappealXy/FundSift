'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createCycleSearch, clockInterval } = require('./cycle-search.cjs');

const transfer = (id, from, to, timeStart, overrides) => ({
  id, from, to, timeStart, currency: 'CNY', amountMinor: '120000', ...overrides,
});
const ids = result => result.cycles.map(cycle => cycle.transfers.map(entry => entry.id));

test('finds an anchored four-leg closed path in order, with exact minor amounts', () => {
  const entries = [
    transfer('opening', 'A', 'B', '2019-01-01 10:01', { amountMinor: '9007199254740995' }),
    transfer('before', 'B', 'A', '2019-01-01 10:00:59'),
    transfer('tied', 'B', 'A', '2019-01-01 10:01:59'),
    transfer('wrong currency', 'B', 'A', '2019-01-01 10:02:00', { currency: 'HKD' }),
    transfer('second', 'B', 'C', '2019-01-02', { amountMinor: '9007199254740993' }),
    transfer('third', 'C', 'D', '2019-01-03 10:00:00', { amountMinor: '9007199254740994' }),
    transfer('last', 'D', 'A', '2019-01-04 10:00:00', { amountMinor: '9007199254740994' }),
    transfer('outside', 'D', 'A', '2019-02-05 10:00:00'),
  ];
  const search = createCycleSearch(entries);
  const result = search.find({ startTransfer: 'opening' });
  assert.deepEqual(ids(result), [['opening', 'second', 'third', 'last']]);
  assert.deepEqual(result.cycles[0].accounts, ['A', 'B', 'C', 'D', 'A']);
  assert.equal(result.cycles[0].smallestLegMinor, '9007199254740993');
  assert.equal(result.cycles[0].candidate, false);
  assert.deepEqual(ids(search.find({ startTransfer: 'opening', maxHops: 3 })), []);
  assert.deepEqual(ids(search.find({ startTransfer: 'opening', minAmountMinor: '9007199254740994' })), []);
  assert.deepEqual(ids(search.find({ startTransfer: 'opening', maxDays: 2 })), []);
  assert.deepEqual(ids(search.find({ startTransfer: 'opening', endBefore: '2019-01-03' })), []);
});

test('Shanghai clock bounds avoid treating uncertain time precision as an ordered path', () => {
  assert.equal(clockInterval('2026-02-28').start, Date.parse('2026-02-27T16:00:00Z'));
  assert.equal(clockInterval('2026-02-28').end, Date.parse('2026-02-28T15:59:59.999Z'));
  assert.equal(clockInterval('2026-02-30'), null);
  const search = createCycleSearch([
    transfer('first', 'A', 'B', '2026-02-28'),
    transfer('on same day', 'B', 'A', '2026-02-28 10:00:01'),
    transfer('at midnight', 'B', 'A', '2026-03-01 00:00:00'),
  ]);
  assert.deepEqual(ids(search.find({ startTransfer: 'first' })), [['first', 'at midnight']]);
});

test('preserves case-normalized amounts and separates explicitly eligible candidates', () => {
  const search = createCycleSearch([
    transfer('first', 'A', 'B', 0),
    transfer('return', 'B', 'A', 1000, { candidate: true }),
    transfer('unknown amount', 'B', 'A', 2000, { amountMinor: null }),
    transfer('zero', 'B', 'A', 2500, { amountMinor: 0 }),
    transfer('unknown currency', 'B', 'A', 3000, { currency: null }),
    transfer('unknown time', 'B', 'A', 'not a date'),
    transfer('unknown counterparty', 'B', '', 4000),
    transfer('self-loop', 'B', 'B', 4000),
  ]);
  assert.deepEqual(search.skipped, { account: 2, time: 1, amount: 2, currency: 1 });
  assert.equal(search.indexedTransfers, 2);
  assert.deepEqual(ids(search.find({ startAccount: 'A' })), []);
  const result = search.find({ startAccount: 'A', includeCandidates: true });
  assert.deepEqual(ids(result), [['first', 'return']]);
  assert.equal(result.cycles[0].candidate, true);
  assert.equal(search.find({ startTransfer: 'unknown amount' }).anchorAvailable, false);
});

test('global and anchored searches signal budget exhaustion and result caps', () => {
  const search = createCycleSearch([
    transfer('open', 'A', 'B', '2026-02-28 00:00:00'),
    transfer('one', 'B', 'A', '2026-02-28 00:00:01'),
    transfer('two', 'B', 'A', '2026-02-28 00:00:02'),
  ]);
  const bounded = search.find({ maxExamined: 1 });
  assert.deepEqual(ids(bounded), []);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.reason, 'examination-limit');
  const limited = search.find({ startTransfer: 'open', limit: 1 });
  assert.deepEqual(ids(limited), [['open', 'one']]);
  assert.equal(limited.truncated, true);
  assert.equal(limited.reason, 'result-limit');
  const complete = search.find({ limit: 2 });
  assert.deepEqual(ids(complete), [['open', 'one'], ['open', 'two']]);
  assert.equal(complete.truncated, false);
});

test('subject returns close only against verified different accounts after an external step', () => {
  const subjectByAccount = new Map([['A', 'own'], ['A2', 'own'], ['A3', 'own'], ['B', 'other']]);
  const search = createCycleSearch([
    transfer('start', 'A', 'B', 1),
    transfer('return', 'B', 'A2', 2),
    transfer('unverified', 'B', 'A-tail-match', 3),
    transfer('same account', 'B', 'A', 4),
    transfer('internal', 'A', 'A2', 5),
    transfer('another internal', 'A2', 'A3', 6),
    transfer('unknown start', 'C', 'B', 1),
  ], { subjectByAccount });
  const bySubject = search.find({ startTransfer: 'start', returnMode: 'subject' });
  assert.deepEqual(ids(bySubject), [['start', 'return']]);
  assert.equal(bySubject.cycles[0].candidate, true);
  assert.equal(bySubject.cycles[0].returnMode, 'subject');
  assert.deepEqual(ids(search.find({ startTransfer: 'start' })), [['start', 'same account']]);
  assert.deepEqual(ids(search.find({ startTransfer: 'internal', returnMode: 'subject' })), []);
  assert.equal(search.find({ startTransfer: 'unknown start', returnMode: 'subject' }).startSubjectKnown, false);
  assert.throws(() => search.find({ returnMode: 'subject' }), /needs a start/);
});
