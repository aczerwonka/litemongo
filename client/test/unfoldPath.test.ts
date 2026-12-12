import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseUnfoldRule, parseUnfoldRules, resolveUnfold, unfoldSuggestions, type UnfoldNode } from '../src/lib/unfoldPath';

const policy = {
  _id: { $oid: '673500030000000000000017' },
  policyNumber: 'POL2-2026-00023',
  premium: { gross: { $numberDecimal: '2248.27' }, net: 2248.27 },
  contractors: [
    { role: 'POLICYHOLDER', contractorId: { $oid: 'a' } },
    { role: 'INSURED', contractorId: { $oid: 'a' } },
    { role: 'BENEFICIARY', contractorId: { $oid: 'b' }, share: { $numberInt: '50' } },
  ],
  covers: [
    { code: 'COVER_FIRE', deductible: { type: 'FIXED', value: 500 } },
    { code: 'COVER_THEFT', deductible: null },
  ],
  tags: ['vip', 'renewal'],
};
const node: UnfoldNode = {
  doc: policy,
  children: {
    claims2: [
      { doc: { claimNumber: 'CLM-1', status: 'OPEN', items: [{ code: 'A' }] }, children: {} },
      { doc: { claimNumber: 'CLM-2', status: 'CLOSED', items: [] }, children: {} },
    ],
  },
};

const ids = (text: string) => {
  const { rule, error } = parseUnfoldRule(text);
  assert.equal(error, undefined, error);
  return resolveUnfold(rule!, 'r0', policy, node).ids.sort();
};

test('a sub-document', () => {
  assert.deepEqual(ids('premium'), ['r0', 'r0.premium']);
});

test('a list alone opens just the list', () => {
  assert.deepEqual(ids('contractors'), ['r0', 'r0.contractors']);
});

test('list.field = value opens the matching items, case-insensitive, forgiving plural', () => {
  const want = ['r0', 'r0.contractors', 'r0.contractors.[0]'];
  assert.deepEqual(ids('contractors.role = POLICYHOLDER'), want);
  assert.deepEqual(ids('contractor.role = policyholder'), want);
  assert.deepEqual(ids('contractors[role=POLICYHOLDER]'), want);
  assert.deepEqual(ids('contractors.role = "POLICYHOLDER"'), want);
});

test('!= and wildcards', () => {
  assert.deepEqual(ids('contractors.role != POLICYHOLDER'), ['r0', 'r0.contractors', 'r0.contractors.[1]', 'r0.contractors.[2]']);
  assert.deepEqual(ids('covers[code=COVER_F*]'), ['r0', 'r0.covers', 'r0.covers.[0]']);
});

test('filter mid-path', () => {
  assert.deepEqual(ids('covers[code=COVER_FIRE].deductible'), ['r0', 'r0.covers', 'r0.covers.[0]', 'r0.covers.[0].deductible']);
});

test('[*] and [index]', () => {
  assert.deepEqual(ids('covers[*]'), ['r0', 'r0.covers', 'r0.covers.[0]', 'r0.covers.[1]']);
  assert.deepEqual(ids('covers[1]'), ['r0', 'r0.covers', 'r0.covers.[1]']);
});

test('list = value matches any direct field of an item', () => {
  assert.deepEqual(ids('covers = cover_theft'), ['r0', 'r0.covers', 'r0.covers.[1]']);
});

test('EJSON numbers compare by value', () => {
  assert.deepEqual(ids('contractors.share = 50'), ['r0', 'r0.contractors', 'r0.contractors.[2]']);
});

test('linked collections, with or without ⛓', () => {
  assert.deepEqual(ids('claims2'), ['r0', 'r0/⛓claims2']);
  assert.deepEqual(ids('⛓claims2.status = OPEN'), ['r0', 'r0/⛓claims2', 'r0/⛓claims2/0']);
  assert.deepEqual(ids('claims2[status=CLOSED]'), ['r0', 'r0/⛓claims2', 'r0/⛓claims2/1']);
  assert.deepEqual(ids('claims2[*].items[code=A]'), ['r0', 'r0/⛓claims2', 'r0/⛓claims2/0', 'r0/⛓claims2/0.items', 'r0/⛓claims2/0.items.[0]']);
});

test('own field wins over a linked collection of the same name; ⛓ picks the link', () => {
  const doc = { contractors: [{ role: 'POLICYHOLDER' }, { role: 'INSURED' }] };
  const n: UnfoldNode = { doc, children: { contractors: [{ doc: { role: 'POLICYHOLDER', name: 'X' }, children: {} }] } };
  const run = (t: string) => resolveUnfold(parseUnfoldRule(t).rule!, 'r0', doc, n).ids.sort();
  assert.deepEqual(run('contractors.role = POLICYHOLDER'), ['r0', 'r0.contractors', 'r0.contractors.[0]']);
  assert.deepEqual(run('⛓contractors.role = POLICYHOLDER'), ['r0', 'r0/⛓contractors', 'r0/⛓contractors/0']);
  assert.ok(unfoldSuggestions([doc], [n]).includes('⛓contractors'));
});

test('no match: nothing to unfold', () => {
  const { rule } = parseUnfoldRule('contractors.role = AGENT');
  assert.deepEqual(resolveUnfold(rule!, 'r0', policy, node), { ids: [], hits: 0 });
  const { rule: missing } = parseUnfoldRule('nope.role = X');
  assert.equal(resolveUnfold(missing!, 'r0', policy, node).hits, 0);
});

test('parse errors in plain words', () => {
  assert.match(parseUnfoldRule('contractors.role =').error ?? '', /Missing value/);
  assert.match(parseUnfoldRule('= X').error ?? '', /Missing path/);
  assert.match(parseUnfoldRule('').error ?? '', /Type a path/);
});

test('several rules with ;', () => {
  const { rules, error } = parseUnfoldRules('premium; contractors.role = INSURED ;');
  assert.equal(error, undefined);
  assert.deepEqual(rules.map((r) => r.text), ['premium', 'contractors.role = INSURED']);
});

test('suggestions offer lists, linked collections and few-valued fields as conditions', () => {
  const s = unfoldSuggestions([policy], [node]);
  for (const p of ['contractors', 'covers', 'premium', 'claims2', 'contractors.role = POLICYHOLDER', 'covers.code = COVER_FIRE']) {
    assert.ok(s.includes(p), `missing suggestion ${p}: ${s.join(' | ')}`);
  }
  assert.ok(!s.some((p) => p.startsWith('contractors.contractorId')), 'id fields are not suggested');
});
