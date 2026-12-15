// GET /api/readonly/v1[/...] — read-only API for the management dashboard's server (contract: netlify/lib/readonly-api.mjs).
//
// Reports the delivery state of saved submissions: the `sub/<id>` records this app keeps in its own Blobs store
// (see lib/submissions.mjs). Delivery metadata only: the submitted text, links, names and the submitter's name are
// never returned (completed records no longer hold them anyway). It never saves, analyses, extracts, retries a
// delivery, writes a sheet row or forwards anything; it only lists and reads keys.
//
// Bounded reads: submission ids are random (chosen by the browser), so the store has no time order to read by.
// One refresh lists the keys (one list request) and reads at most MAX_RECORDS records, 10 at a time; the result is
// kept for 5 minutes per instance so paging through it does not read the store again. Every answer reports what the
// refresh covered (completeness), and a store larger than MAX_RECORDS is reported as partial, never silently cut.
import { defaultStore } from '../lib/store.mjs';
import { createReadonlyApi, paginate, unavailable, notFound, checkAborted } from '../lib/readonly-api.mjs';

export const app = {
  id: 'sb-social-submission', name: 'Signal Intake', url: 'https://sb-social-sub.netlify.app/',
  notes: ['Delivery metadata only; submitted text and submitter names are not returned.', 'The submitter name kept in the browser (localStorage) is not reported.'],
};
const MAX_RECORDS = 1000;
const SNAPSHOT_MS = 5 * 60_000;
const ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const iso = (v) => (Number.isFinite(v) && v > 0 ? new Date(v).toISOString() : typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
const SHEET = new Set(['pending', 'inflight', 'done']);
const DASH = new Set(['pending', 'inflight', 'delivered', 'failed', 'uncertain', 'rejected', 'not_configured']);

export function toRecord(id, r) {
  if (!r || typeof r !== 'object' || !r.sheet || !r.dashboard) return null;
  const sheet = SHEET.has(r.sheet.state) ? r.sheet.state : 'unknown';
  const dash = DASH.has(r.dashboard.state) ? r.dashboard.state : 'unknown';
  const complete = sheet === 'done' && dash === 'delivered';
  return {
    id, submitted_at: iso(r.submittedAt) || iso(r.createdAt),
    status: complete ? 'complete' : sheet !== 'done' ? 'saving' : 'delivery_pending',
    sheet: { state: sheet, row: Number.isInteger(r.sheet.row) ? r.sheet.row : null, attempts: Number.isInteger(r.sheet.attempts) ? r.sheet.attempts : null },
    dashboard: { state: dash, attempts: Number.isInteger(r.dashboard.attempts) ? r.dashboard.attempts : null, delivered_at: iso(r.dashboard.deliveredAt) },
    completed_at: iso(r.completedAt), updated_at: iso(r.updatedAt),
  };
}

async function mapLimit(items, n, fn, signal) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { checkAborted(signal); const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

export async function readAll(store = defaultStore(), signal) {
  let keys;
  try { keys = (await store.list('sub/')).filter((k) => ID_RE.test(k.slice(4))).sort(); }
  catch { throw unavailable('Saved submissions could not be listed.'); }
  const read = keys.slice(0, MAX_RECORDS);
  let unreadable = 0, invalid = 0, vanished = 0;
  const rows = (await mapLimit(read, 10, async (k) => {
    let cur;
    try { cur = await store.get(k); } catch { unreadable++; return null; }
    if (!cur) { vanished++; return null; } // listed, then gone before the read: not an error, not counted as data
    const r = toRecord(k.slice(4), cur.data);
    if (!r) invalid++;
    return r;
  }, signal)).filter(Boolean);
  rows.sort((a, b) => ((b.submitted_at || '') < (a.submitted_at || '') ? -1 : (b.submitted_at || '') > (a.submitted_at || '') ? 1 : a.id < b.id ? -1 : 1));
  const reasons = [];
  if (keys.length > MAX_RECORDS) reasons.push(`more_than_${MAX_RECORDS}_records_only_${MAX_RECORDS}_read`);
  if (unreadable) reasons.push('some_records_unreadable');
  if (invalid) reasons.push('some_records_not_in_the_expected_shape');
  const completeness = { records_listed: keys.length, records_read: read.length, records_returned: rows.length,
    records_unreadable: unreadable, records_invalid: invalid, records_gone_during_read: vanished, read_limit: MAX_RECORDS };
  return { rows, reasons, completeness };
}

export function buildHandler(store) {
  const open = () => store || defaultStore();
  let snap = null; // { at, value } — the last refresh, reused while paging
  const snapshot = async (signal) => {
    if (snap && Date.now() - snap.at < SNAPSHOT_MS) return snap.value;
    const value = await readAll(open(), signal);
    snap = { at: Date.now(), value };
    return value;
  };
  return createReadonlyApi({
    app,
    otherSecrets: ['SITE_PASSWORD', 'SESSION_SIGNING_SECRET', 'SUBMIT_TOKEN', 'CLAUDE_API_KEY', 'SUPADATA_API_KEY'],
    datasets: {
      submissions: {
        description: 'Saved submissions and where each one is in delivery (sheet row saved, dashboard delivered), newest first.',
        pollMinutes: 60, cacheMs: 5 * 60_000, timezone: 'UTC',
        query: { params: { status: { values: ['complete', 'saving', 'delivery_pending'] } }, dates: { maxDays: 366 }, page: { default: 100, max: 500 } },
        list: async ({ query, signal }) => {
          const { rows, reasons, completeness } = await snapshot(signal);
          let list = rows;
          if (query.filters.status) list = list.filter((r) => r.status === query.filters.status);
          if (query.from) list = list.filter((r) => r.submitted_at && r.submitted_at.slice(0, 10) >= query.from && r.submitted_at.slice(0, 10) <= query.to);
          const { page, pagination } = paginate(list, query);
          return { data: page, pagination, status: reasons.length ? 'partial' : undefined, status_reasons: reasons, completeness,
            data_updated_at: rows.reduce((m, r) => (r.updated_at && (!m || r.updated_at > m) ? r.updated_at : m), null) };
        },
        detail: async (_c, id) => {
          if (!ID_RE.test(id)) throw notFound();
          let cur;
          try { cur = await open().get('sub/' + id); } catch { throw unavailable('The submission could not be read.'); }
          if (!cur) throw notFound();
          const r = toRecord(id, cur.data);
          if (!r) return { data: { id, status: 'unreadable' }, status: 'partial', status_reasons: ['record_not_in_the_expected_shape'] };
          return { data: r, data_updated_at: r.updated_at };
        },
      },
    },
  });
}

export const readonlyHandler = buildHandler();
export default async (req) => readonlyHandler(req, process.env);
export const config = { path: ['/api/readonly/v1', '/api/readonly/v1/*'] };
