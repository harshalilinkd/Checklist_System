// Admin correction: record a doer's occurrences on given dates as Done ON
// TIME (actual_date = planned_date). Use when a completion was made on time
// but didn't save (or was saved late) — e.g. the pre-fix session-expiry bug.
//
// Only touches rows that are still pending or were completed LATE; rows
// already done on time (or early) are left exactly as they are.
// Previews by default; pass --apply to write (single transaction).
//
// Usage:
//   node scripts/mark-on-time.js <email> <YYYY-MM-DD> [<YYYY-MM-DD> ...] [--apply]

require('dotenv').config();
const { Client, types } = require('pg');
types.setTypeParser(1082, v => v);

const APPLY = process.argv.includes('--apply');
const [email, ...dates] = process.argv.slice(2).filter(a => a !== '--apply');
if (!email || !dates.length || !dates.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d))) {
  console.error('Usage: node scripts/mark-on-time.js <email> <YYYY-MM-DD> [...] [--apply]');
  process.exit(1);
}

const NEEDS_FIX = `(m.status <> 'Done' or m.actual_date > m.planned_date)`;

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  try {
    const doer = (await c.query('select name, email from doers where email = $1', [email.toLowerCase()])).rows[0];
    if (!doer) throw new Error(`No doer with email ${email}`);
    console.log(`Doer: ${doer.name} <${doer.email}>   dates: ${dates.join(', ')}\n`);

    await c.query('begin');
    const rows = (await c.query(`
      select m.occurrence_key, m.planned_date, m.status, m.actual_date, t.task_name, ${NEEDS_FIX} as needs_fix
        from master_checklist m join tasks t on t.task_id = m.task_id
       where m.doer_email = $1 and m.planned_date = any($2::date[])
       order by m.planned_date, t.task_name`, [doer.email, dates])).rows;
    for (const r of rows) {
      const was = r.status === 'Done' ? `Done ${r.actual_date}` : 'pending';
      console.log(`  ${r.needs_fix ? 'FIX ' : 'ok  '} ${r.planned_date}  ${was.padEnd(16)} ${r.task_name}`);
    }
    const missing = dates.filter(d => !rows.some(r => r.planned_date === d));
    if (missing.length) console.log(`\n  (no master_checklist rows on: ${missing.join(', ')})`);
    const archived = (await c.query(
      'select count(*)::int n from archive where doer_email = $1 and planned_date = any($2::date[])', [doer.email, dates])).rows[0].n;
    if (archived) console.log(`  (${archived} archived row(s) on these dates were not touched)`);

    const toFix = rows.filter(r => r.needs_fix).length;
    if (!APPLY) {
      await c.query('rollback');
      console.log(`\n[PREVIEW] ${toFix} row(s) would be set to Done on time. Re-run with --apply to write.`);
      return;
    }

    const upd = await c.query(`
      update master_checklist m
         set status = 'Done', actual_date = m.planned_date
       where m.doer_email = $1 and m.planned_date = any($2::date[]) and ${NEEDS_FIX}`, [doer.email, dates]);
    if (upd.rowCount !== toFix) throw new Error(`expected ${toFix} updates, got ${upd.rowCount}`);
    await c.query('commit');
    console.log(`\nUpdated ${upd.rowCount} row(s) → Done on time. (Backend cache refreshes within 60s.)`);
  } catch (e) {
    await c.query('rollback').catch(() => {});
    console.error('Failed, rolled back:', e.message);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
})();
