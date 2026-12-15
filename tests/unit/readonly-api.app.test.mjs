// Read-only API: submission delivery state (synthetic records only). Never saves, forwards or writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHandler, config } from '../../netlify/functions/readonly-api.mjs';

const TOKEN = 'synthetic-readonly-token-aaaaaaaaaaaaaaaaaaaa';
const env = { READONLY_API_ENABLED: 'true', READONLY_API_TOKEN: TOKEN, SUBMIT_TOKEN: 'synthetic-submit-token-zzzzzzzzzzzzzzzzzzzzzz', SITE_PASSWORD: 'synthetic-site-password-yyyyyyyyyyyyyyyyyyyy' };
const T = (s) => Date.parse(s);
const RECS = {
  'sub/aaaaaaaa-0001': { fingerprint: 'x', fields: null, submittedAt: '2026-03-01T08:00:00.000Z', createdAt: T('2026-03-01T08:00:00Z'), completedAt: T('2026-03-01T08:00:05Z'), updatedAt: T('2026-03-01T08:00:05Z'),
    sheet: { state: 'done', row: 12, attempts: 1 }, dashboard: { state: 'delivered', attempts: 1, deliveredAt: T('2026-03-01T08:00:04Z'), httpStatus: 201 }, statusCell: 'x', lease: null },
  'sub/aaaaaaaa-0002': { fingerprint: 'y', fields: { rawInput: 'SYNTHETIC PRIVATE TEXT', sourceUrl: 'https://example.test/p', platform: 'tiktok', sourceName: 'n', submittedBy: 'Synthetic Person' },
    submittedAt: '2026-03-02T08:00:00.000Z', updatedAt: T('2026-03-02T08:00:09Z'), sheet: { state: 'done', row: 13, attempts: 1 }, dashboard: { state: 'failed', attempts: 2, httpStatus: 500 }, lease: { owner: 'o', until: 1 } },
  'sub/aaaaaaaa-0003': { submittedAt: '2026-02-01T08:00:00.000Z', updatedAt: T('2026-02-01T08:00:01Z'), sheet: { state: 'pending', row: null, attempts: 0 }, dashboard: { state: 'pending', attempts: 0 } },
  'pending/aaaaaaaa-0002': { id: 'x' },
  'session/abc': { secret: 'no' },
};
function store({ failList = false } = {}) {
  const calls = [];
  return { calls,
    async list(prefix) { calls.push(['list', prefix]); if (failList) throw new Error('down'); return Object.keys(RECS).filter((k) => k.startsWith(prefix)); },
    async get(k) { calls.push(['get', k]); return RECS[k] ? { data: RECS[k], etag: 'e' } : null; },
    async create() { calls.push(['create']); throw new Error('no writes'); }, async replace() { calls.push(['replace']); throw new Error('no writes'); },
    async update() { calls.push(['update']); throw new Error('no writes'); }, async delete() { calls.push(['delete']); throw new Error('no writes'); },
  };
}
const call = async (s, p, token = TOKEN) => { const r = await buildHandler(s)(new Request('https://example.test/api/readonly/v1' + p, { headers: { authorization: 'Bearer ' + token } }), env); return { r, j: await r.json() }; };

test('mounted on the read-only path', () => assert.deepEqual(config.path, ['/api/readonly/v1', '/api/readonly/v1/*']));

test('lists delivery metadata newest first; no text or names; reads only sub/ keys; never writes', async () => {
  const s = store();
  const { j } = await call(s, '/datasets/submissions');
  assert.deepEqual(j.data.map((x) => [x.id, x.status]), [['aaaaaaaa-0002', 'delivery_pending'], ['aaaaaaaa-0001', 'complete'], ['aaaaaaaa-0003', 'saving']]);
  assert.deepEqual(Object.keys(j.data[0]).sort(), ['completed_at', 'dashboard', 'id', 'sheet', 'status', 'submitted_at', 'updated_at']);
  const text = JSON.stringify(j);
  for (const secret of ['SYNTHETIC PRIVATE TEXT', 'Synthetic Person', 'tiktok', 'example.test/p']) assert.ok(!text.includes(secret), secret);
  assert.equal(j.data_updated_at, '2026-03-02T08:00:09.000Z');
  assert.ok(s.calls.every((c) => c[0] === 'list' || (c[0] === 'get' && c[1].startsWith('sub/'))));
});

test('filters, dates, detail', async () => {
  const s = store();
  assert.deepEqual((await call(s, '/datasets/submissions?status=complete')).j.data.map((x) => x.id), ['aaaaaaaa-0001']);
  assert.deepEqual((await call(s, '/datasets/submissions?from=2026-03-01&to=2026-03-31')).j.data.map((x) => x.id), ['aaaaaaaa-0002', 'aaaaaaaa-0001']);
  const d = (await call(s, '/datasets/submissions/aaaaaaaa-0001')).j;
  assert.equal(d.data.sheet.row, 12); assert.equal(d.data.dashboard.delivered_at, '2026-03-01T08:00:04.000Z');
  assert.equal((await call(s, '/datasets/submissions/zzzzzzzz-9999')).r.status, 404);
});

test('empty vs unavailable; other secrets are not credentials', async () => {
  const empty = { async list() { return []; }, async get() { return null; } };
  const e = (await call(empty, '/datasets/submissions')).j;
  assert.equal(e.status, 'empty'); assert.equal(e.data_updated_at, null);
  const { r, j } = await call(store({ failList: true }), '/datasets/submissions');
  assert.equal(r.status, 503); assert.equal(j.error.code, 'source_unavailable');
  assert.equal((await call(store(), '/datasets/submissions', env.SUBMIT_TOKEN)).r.status, 401);
});

test('invalid and unreadable records make the answer partial, with counts; a record gone mid-read is not an error', async () => {
  const s = store();
  const base = s.get;
  const extra = { 'sub/bbbbbbbb-0009': { submittedAt: '2026-03-03T08:00:00.000Z' /* no sheet/dashboard state */ } };
  s.list = async (prefix) => [...Object.keys(RECS), ...Object.keys(extra), 'sub/cccccccc-0010', 'sub/dddddddd-0011'].filter((k) => k.startsWith(prefix));
  s.get = async (k) => { if (k === 'sub/cccccccc-0010') throw new Error('read failed'); if (extra[k]) return { data: extra[k], etag: 'e' }; return base(k); };
  const { j } = await call(s, '/datasets/submissions');
  assert.equal(j.status, 'partial');
  assert.deepEqual(j.status_reasons, ['some_records_unreadable', 'some_records_not_in_the_expected_shape']);
  assert.deepEqual(j.completeness, { records_listed: 6, records_read: 6, records_returned: 3, records_unreadable: 1, records_invalid: 1, records_gone_during_read: 1, read_limit: 1000 });
  assert.equal(j.data.length, 3);
  const d = await call(s, '/datasets/submissions/bbbbbbbb-0009');
  assert.equal(d.r.status, 200); assert.equal(d.j.status, 'partial'); assert.equal(d.j.data.status, 'unreadable');
  const clean = await call(store(), '/datasets/submissions');
  assert.equal(clean.j.status, 'ok'); assert.equal(clean.j.completeness.records_invalid, 0);
});

test('paging reuses one refresh instead of re-reading the store for each page', async () => {
  const s = store();
  const h = buildHandler(s);
  const go = async (p) => (await h(new Request('https://example.test/api/readonly/v1' + p, { headers: { authorization: 'Bearer ' + TOKEN } }), env)).json();
  const p1 = await go('/datasets/submissions?limit=1');
  const reads = s.calls.length;
  const p2 = await go('/datasets/submissions?limit=1&cursor=' + p1.pagination.next_cursor);
  await go('/datasets/submissions?status=complete');
  assert.equal(s.calls.length, reads, 'no further store calls within the refresh window');
  assert.equal(p2.data[0].id, 'aaaaaaaa-0001');
});

test('more records than the read limit: partial, never silently cut', async () => {
  const many = {};
  for (let i = 0; i < 1005; i++) many[`sub/zzzzzzzz-${String(i).padStart(4, '0')}`] = { submittedAt: '2026-03-01T08:00:00.000Z', sheet: { state: 'done' }, dashboard: { state: 'delivered' } };
  const s = { async list(p) { return Object.keys(many).filter((k) => k.startsWith(p)); }, async get(k) { return many[k] ? { data: many[k] } : null; } };
  const { j } = await call(s, '/datasets/submissions?limit=5');
  assert.equal(j.status, 'partial'); assert.deepEqual(j.status_reasons, ['more_than_1000_records_only_1000_read']);
  assert.equal(j.completeness.records_listed, 1005); assert.equal(j.completeness.records_read, 1000);
});
