// Regenerate master_checklist from the tasks table's start_date → end_date
// range (FY-clamped). Leaves tasks, doers, and archive untouched.
//
// Completion history is NEVER touched: only pending (non-Done) rows are
// deleted and regenerated. Every Done row — and its actual_date — is kept
// (the re-insert uses ON CONFLICT DO NOTHING, so a regenerated occurrence
// that is already Done is skipped). The transaction aborts if the Done
// rows differ in any way after the rebuild.
//
// Usage:  node scripts/regen-master-from-tasks.js [--dry]

require('dotenv').config();
const { Client } = require('pg');
const { generateOccurrences, reloadHolidays, FY_START, FY_END } = require('../../backend/lib/occurrences');

const BATCH = 500;

async function bulkInsert(client, rows, { quiet = false } = {}) {
  let inserted = 0;
  if (rows.length === 0) return inserted;
  const cols = ['occurrence_key', 'task_id', 'doer_email', 'planned_date', 'freq', 'status'];
  for (let i = 0; i < rows.length; i += BATCH) {
    const slice = rows.slice(i, i + BATCH);
    const params = [];
    const tuples = slice.map((row, rIdx) => {
      const placeholders = cols.map((_, cIdx) => `$${rIdx * cols.length + cIdx + 1}`);
      params.push(...cols.map(c => row[c]));
      return `(${placeholders.join(', ')})`;
    });
    const sql = `insert into master_checklist (${cols.join(', ')}) values ${tuples.join(', ')} on conflict (occurrence_key) do nothing`;
    inserted += (await client.query(sql, params)).rowCount;
    if (!quiet) process.stdout.write(`\r  inserted ${Math.min(i + BATCH, rows.length)}/${rows.length}`);
  }
  if (!quiet) process.stdout.write('\n');
  return inserted;
}

// Generate occurrences per task — pass rangeTo=FY_END so tasks with null
// end_date still fill the whole FY (otherwise they cap at start+12 months).
function buildRows(tasks) {
  const rows = [];
  const dedupe = new Set();
  for (const t of tasks) {
    const startIso = t.start_date instanceof Date ? t.start_date.toISOString().slice(0,10) : String(t.start_date);
    const endIso = t.end_date ? (t.end_date instanceof Date ? t.end_date.toISOString().slice(0,10) : String(t.end_date)) : null;
    const occs = generateOccurrences({
      task_id: t.task_id,
      doer_email: t.doer_email,
      frequency: t.frequency,
      start_date: startIso,
      end_date: endIso,
    }, { rangeFrom: process.env.START_FROM || undefined, rangeTo: FY_END });
    for (const o of occs) {
      if (dedupe.has(o.occurrence_key)) continue;
      dedupe.add(o.occurrence_key);
      rows.push({
        occurrence_key: o.occurrence_key,
        task_id: o.task_id,
        doer_email: o.doer_email,
        planned_date: o.planned_date,
        freq: o.freq,
        status: 'Scheduled',
      });
    }
  }
  return rows;
}

// Fingerprint of all completion history: if any Done row disappears or its
// actual_date changes, the fingerprint changes.
async function doneFingerprint(client) {
  const r = await client.query(`
    select count(*)::int n,
           md5(coalesce(string_agg(occurrence_key || '|' || actual_date, ',' order by occurrence_key), '')) h
      from master_checklist where status = 'Done'`);
  return r.rows[0];
}

// Must run inside the caller's transaction. Throws (→ caller rolls back) if
// the Done rows are not bit-for-bit identical afterwards.
async function rebuildPending(client, rows, opts) {
  const before = await doneFingerprint(client);
  const removed = await client.query("delete from master_checklist where status <> 'Done'");
  const inserted = await bulkInsert(client, rows, opts);
  const after = await doneFingerprint(client);
  if (after.n !== before.n || after.h !== before.h) {
    throw new Error(`Done rows changed during rebuild (${before.n} → ${after.n}) — aborting`);
  }
  return { removed: removed.rowCount, inserted, doneKept: after.n };
}

async function main() {
  const DRY = process.argv.includes('--dry');
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  console.log('Connected.');
  console.log(`FY clamp: ${FY_START} .. ${FY_END}\n`);

  // Without this the generator only skips Sundays, not admin-listed holidays.
  const nHolidays = await reloadHolidays((text, params) => c.query(text, params));
  console.log(`Holidays loaded: ${nHolidays}`);

  const tasks = (await c.query('select task_id, doer_email, frequency, start_date, end_date, status from tasks where status = $1', ['Active'])).rows;
  console.log(`Active tasks in DB: ${tasks.length}`);

  const rows = buildRows(tasks);
  const byFreq = rows.reduce((m, r) => (m[r.freq] = (m[r.freq]||0) + 1, m), {});
  console.log(`Total occurrences generated: ${rows.length}`);
  console.log('By frequency:', byFreq);

  if (DRY) {
    console.log('\n[DRY RUN] master_checklist not touched.');
    await c.end();
    return;
  }

  console.log('\n── Regenerating pending rows (Done history preserved) ──');
  await c.query('begin');
  try {
    const res = await rebuildPending(c, rows);
    await c.query('commit');
    console.log(`Removed ${res.removed} pending rows, inserted ${res.inserted}, kept ${res.doneKept} Done rows untouched.`);
    console.log('Commit OK.');
  } catch (e) {
    await c.query('rollback');
    console.error('Failed, rolled back:', e);
    process.exitCode = 1;
    await c.end();
    return;
  }

  const after = await c.query('select count(*)::int n, min(planned_date) min, max(planned_date) max from master_checklist');
  const status = (await c.query("select status, count(*)::int n from master_checklist group by status order by status")).rows;
  console.log('\n── Final state ──');
  console.log(`  master_checklist: ${after.rows[0].n} rows`);
  console.log(`  range:            ${after.rows[0].min} .. ${after.rows[0].max}`);
  status.forEach(r => console.log(`  ${r.status.padEnd(16)} ${r.n}`));
  console.log('\nRestart the backend (or wait 60s) so cached windows pick this up.');

  await c.end();
}

module.exports = { buildRows, rebuildPending };

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}
