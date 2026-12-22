// Guard test for "a task marked Done must never come back as Delayed".
//
// Runs the real backend code against the live DB but NEVER commits:
//   - everything happens inside one transaction that is rolled back;
//   - all writes go to a temp copy of master_checklist (pg_temp shadows the
//     public table for unqualified names), so no real row is touched/locked;
//   - only the DB-guard checks target public.master_checklist, each inside a
//     savepoint that is rolled back immediately.
//
// Usage:  node scripts/test-done-permanence.js

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const assert = require('assert');
const { pool, TODAY_SQL } = require('../../backend/db');
const { COMPUTED_STATUS_SQL } = require('../../backend/lib/status');
const { reloadHolidays } = require('../../backend/lib/occurrences');
const { resolveActualDate, markOccurrenceDone } = require('../../backend/lib/mark-done');
const { buildRows, rebuildPending } = require('./regen-master-from-tasks');

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log('  PASS', name); }
  catch (e) { failures++; console.log('  FAIL', name, '\n        ', e.message); }
}

(async () => {
  console.log('\nresolveActualDate');
  const T = '2026-12-22';
  await check('no date → server decides (today)', () =>
    assert.deepStrictEqual(resolveActualDate(undefined, T, false), { ok: true, date: null }));
  await check('user: replayed click from 2 days ago accepted (Sat click, Mon replay)', () =>
    assert.deepStrictEqual(resolveActualDate('2026-12-20', T, false), { ok: true, date: '2026-12-20' }));
  await check('user: future date rejected', () =>
    assert.strictEqual(resolveActualDate('2026-12-23', T, false).ok, false));
  await check('user: backdating beyond the window rejected', () =>
    assert.strictEqual(resolveActualDate('2026-12-10', T, false).ok, false));
  await check('admin: older backdate allowed', () =>
    assert.deepStrictEqual(resolveActualDate('2026-12-10', T, true), { ok: true, date: '2026-12-10' }));
  await check('admin: future date still rejected', () =>
    assert.strictEqual(resolveActualDate('2026-12-23', T, true).ok, false));
  await check('malformed / impossible dates rejected', () => {
    for (const bad of ['22/12/2026', '2026-02-30', 'x', '2026-1-5', 20261222])
      assert.strictEqual(resolveActualDate(bad, T, true).ok, false, String(bad));
  });

  const client = await pool.connect();
  const q = (text, params) => client.query(text, params);
  // Every DB check runs in a savepoint that is ALWAYS rolled back, so checks
  // are isolated from each other and nothing persists.
  const sp = (name, fn) => check(name, async () => {
    await q('savepoint t');
    try { await fn(); } finally { await q('rollback to savepoint t'); }
  });

  try {
    await q('begin');
    await q('create temp table master_checklist (like public.master_checklist including all) on commit drop');
    await q('insert into master_checklist select * from public.master_checklist');

    const today = (await q(`select ${TODAY_SQL}::text d`)).rows[0].d;
    const doneSnapshot = async () => (await q(`
      select count(*)::int n,
             md5(string_agg(occurrence_key || '|' || actual_date, ',' order by occurrence_key)) h
        from master_checklist where status = 'Done'`)).rows[0];
    const pendingPast = (await q(`
      select occurrence_key, planned_date from master_checklist
       where status <> 'Done' and planned_date < ${TODAY_SQL}
       order by planned_date desc limit 1`)).rows[0];
    const doneOnTime = (await q(`
      select occurrence_key, actual_date from master_checklist
       where status = 'Done' and actual_date = planned_date limit 1`)).rows[0];
    assert.ok(pendingPast && doneOnTime, 'fixture rows not found');

    console.log('\nmark-done (temp copy)');
    await sp('pending row → Done, actual_date = server today (IST)', async () => {
      const r = await markOccurrenceDone(q, pendingPast.occurrence_key, null);
      assert.strictEqual(r.alreadyDone, false);
      assert.strictEqual(r.row.status, 'Done');
      assert.strictEqual(r.row.actual_date, today);
    });
    await sp('pending row → Done with a replayed click date', async () => {
      const r = await markOccurrenceDone(q, pendingPast.occurrence_key, pendingPast.planned_date);
      assert.strictEqual(r.row.actual_date, pendingPast.planned_date);
    });
    await sp('re-marking a Done row never moves its actual_date (retry / double-click / replay)', async () => {
      const r1 = await markOccurrenceDone(q, doneOnTime.occurrence_key, null);
      assert.strictEqual(r1.alreadyDone, true);
      assert.strictEqual(r1.row.actual_date, doneOnTime.actual_date);
      const r2 = await markOccurrenceDone(q, doneOnTime.occurrence_key, today);
      assert.strictEqual(r2.row.actual_date, doneOnTime.actual_date);
    });
    await sp('unknown occurrence → no row', async () => {
      const r = await markOccurrenceDone(q, 'does-not-exist', null);
      assert.strictEqual(r.row, null);
    });

    console.log('\ncomputed status across day transitions');
    for (const shift of [0, 1, 2, 7, 30, 365]) {
      await sp(`every Done row is still "Done" at today+${shift}`, async () => {
        const shifted = COMPUTED_STATUS_SQL.split(TODAY_SQL).join(`(${TODAY_SQL} + ${shift})`);
        const r = await q(`select count(*)::int n from master_checklist m where m.status = 'Done' and (${shifted}) <> 'Done'`);
        assert.strictEqual(r.rows[0].n, 0);
      });
    }
    await sp('"Delayed" = exactly the incomplete rows past their date', async () => {
      const r = await q(`
        select (${COMPUTED_STATUS_SQL}) s, (m.status = 'Done') done, (m.planned_date < ${TODAY_SQL}) past, count(*)::int n
          from master_checklist m group by 1, 2, 3`);
      for (const g of r.rows) {
        if (g.s === 'Delayed') assert.ok(!g.done && g.past, JSON.stringify(g));
        if (!g.done && g.past) assert.strictEqual(g.s, 'Delayed', JSON.stringify(g));
      }
    });

    console.log('\nregeneration / rebuilds (temp copy)');
    await reloadHolidays(q);
    await sp('re-generating an occurrence that is already Done leaves it Done (ON CONFLICT)', async () => {
      const row = (await q('select * from master_checklist where occurrence_key = $1', [doneOnTime.occurrence_key])).rows[0];
      await q(`insert into master_checklist (occurrence_key, task_id, doer_email, planned_date, freq, status)
               values ($1, $2, $3, $4, $5, 'Scheduled') on conflict (occurrence_key) do nothing`,
              [row.occurrence_key, row.task_id, row.doer_email, row.planned_date, row.freq]);
      const after = (await q('select status, actual_date from master_checklist where occurrence_key = $1', [row.occurrence_key])).rows[0];
      assert.deepStrictEqual(after, { status: 'Done', actual_date: doneOnTime.actual_date });
    });
    await sp('full rebuild (regen-master-from-tasks) keeps every Done row and its date', async () => {
      const before = await doneSnapshot();
      const tasks = (await q("select task_id, doer_email, frequency, start_date, end_date from tasks where status = 'Active'")).rows;
      const res = await rebuildPending(client, buildRows(tasks), { quiet: true });
      const after = await doneSnapshot();
      assert.deepStrictEqual(after, before);
      assert.ok(res.inserted > 0, 'rebuild regenerated no pending rows');
    });

    console.log('\nDB guard on public.master_checklist');
    const realDone = (await q(`select occurrence_key, actual_date from public.master_checklist where status = 'Done' limit 1`)).rows[0];
    await sp('Done → Scheduled is refused by the database', () =>
      assert.rejects(q(`update public.master_checklist set status = 'Scheduled' where occurrence_key = $1`, [realDone.occurrence_key]), /cannot be reverted/));
    await sp('clearing actual_date on a Done row is refused', () =>
      assert.rejects(q(`update public.master_checklist set actual_date = null where occurrence_key = $1`, [realDone.occurrence_key]), /cannot be reverted/));
    await sp('admin correction of a Done row\'s actual_date is still allowed', async () => {
      const r = await q(`update public.master_checklist set actual_date = actual_date - 1 where occurrence_key = $1`, [realDone.occurrence_key]);
      assert.strictEqual(r.rowCount, 1);
    });
  } finally {
    await q('rollback').catch(() => {});
    client.release();
    await pool.end();
  }

  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
