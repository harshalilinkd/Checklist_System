const express = require('express');
const crypto = require('crypto');
const { query, withTx } = require('../db');
const { generateOccurrences } = require('../lib/occurrences');
const { invalidateMaster, invalidateTasks } = require('../cache');
const { requireAdmin } = require('../auth');

const router = express.Router();

function makeTaskId(taskName, email) {
  const h = crypto.createHash('sha1').update(`${taskName}|${email}`).digest('hex');
  return 't_' + h.slice(0, 16);
}

async function upsertOccurrences(client, occurrences) {
  if (occurrences.length === 0) return 0;
  const BATCH = 500;
  let inserted = 0;
  for (let i = 0; i < occurrences.length; i += BATCH) {
    const slice = occurrences.slice(i, i + BATCH);
    const cols = ['occurrence_key', 'task_id', 'doer_email', 'planned_date', 'freq', 'status'];
    const params = [];
    const tuples = slice.map((row, rIdx) => {
      const placeholders = cols.map((_, cIdx) => `$${rIdx * cols.length + cIdx + 1}`);
      params.push(...cols.map(c => row[c]));
      return `(${placeholders.join(', ')})`;
    });
    const sql = `
      insert into master_checklist (${cols.join(', ')})
      values ${tuples.join(', ')}
      on conflict (occurrence_key) do nothing
    `;
    const r = await client.query(sql, params);
    inserted += r.rowCount;
  }
  return inserted;
}

router.post('/', requireAdmin, async (req, res, next) => {
  try {
    const { task_name, doer_email, frequency, start_date, end_date, assigned_by, status } = req.body || {};
    if (!task_name || !doer_email || !frequency || !start_date) {
      return res.status(400).json({ error: 'task_name, doer_email, frequency, start_date are required', code: 400 });
    }
    const task_id = req.body.task_id || makeTaskId(task_name, doer_email);
    const finalStatus = status || 'Active';

    const result = await withTx(async (client) => {
      const r = await client.query(
        `insert into tasks (task_id, task_name, doer_email, frequency, start_date, end_date, assigned_by, status)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (task_id) do update
           set task_name = excluded.task_name,
               doer_email = excluded.doer_email,
               frequency = excluded.frequency,
               start_date = excluded.start_date,
               end_date = excluded.end_date,
               assigned_by = excluded.assigned_by,
               status = excluded.status
         returning *`,
        [task_id, task_name, doer_email, frequency, start_date, end_date, assigned_by, finalStatus]
      );
      const task = r.rows[0];
      // Don't schedule work for a deactivated doer (left the company) or an
      // Inactive task — same rule as the weekly extend job.
      const active = await client.query("select 1 from doers where email = $1 and status = 'Active'", [doer_email]);
      const occurrences = active.rowCount && task.status === 'Active' ? generateOccurrences(task) : [];
      const inserted = await upsertOccurrences(client, occurrences);
      return { task, occurrencesGenerated: occurrences.length, inserted };
    });

    invalidateTasks();
    invalidateMaster();
    res.json(result);
  } catch (e) { next(e); }
});

// Editing a task must update the schedule end-to-end:
//   1. UPDATE the task row.
//   2. DELETE every non-Done master_checklist row for this task — those
//      were generated from the OLD schedule and may no longer fit (eg.
//      frequency changed D→W, start/end shifted, doer reassigned).
//   3. Re-generate occurrences from the new schedule and insert. Done rows
//      survive untouched (audit trail), and ON CONFLICT preserves any Done
//      row that happens to coincide with a new occurrence.
router.put('/:id', requireAdmin, async (req, res, next) => {
  try {
    const { task_name, doer_email, frequency, start_date, end_date, assigned_by, status } = req.body || {};
    const task_id = req.params.id;

    const result = await withTx(async (client) => {
      const r = await client.query(
        `update tasks set
           task_name = coalesce($2, task_name),
           doer_email = coalesce($3, doer_email),
           frequency = coalesce($4, frequency),
           start_date = coalesce($5, start_date),
           end_date = $6,
           assigned_by = $7,
           status = coalesce($8, status)
         where task_id = $1
         returning *`,
        [task_id, task_name, doer_email, frequency, start_date, end_date, assigned_by, status]
      );
      if (r.rowCount === 0) return null;
      const task = r.rows[0];

      // Wipe stale future/pending occurrences (keeps Done rows for history).
      const removed = await client.query(
        `delete from master_checklist
           where task_id = $1 and status != 'Done'
           returning id`,
        [task_id]
      );

      // Regenerate only if the (possibly reassigned) doer is Active and the
      // task itself is Active — setting a task Inactive pauses it (its
      // pending dates were just removed above; Done rows stay).
      const active = await client.query("select 1 from doers where email = $1 and status = 'Active'", [task.doer_email]);
      const occurrences = active.rowCount && task.status === 'Active' ? generateOccurrences(task) : [];
      const inserted = await upsertOccurrences(client, occurrences);
      return { task, occurrencesGenerated: occurrences.length, removed: removed.rowCount, inserted };
    });

    if (!result) return res.status(404).json({ error: 'Task not found', code: 404 });
    invalidateTasks();
    invalidateMaster();
    res.json(result);
  } catch (e) { next(e); }
});

router.delete('/:id', requireAdmin, async (req, res, next) => {
  try {
    // History-preserving delete:
    //   1. Move past Done occurrences to `archive` (preserves doer history,
    //      scorecard stats, audit trail). Archive has no FK to tasks so they
    //      survive the task removal.
    //   2. Delete the task. ON DELETE CASCADE auto-removes any remaining
    //      master_checklist rows (future / not-done occurrences).
    const result = await withTx(async (client) => {
      // Capture task_name first so it survives the task row's deletion.
      const taskRow = await client.query('select task_name from tasks where task_id = $1', [req.params.id]);
      const taskName = taskRow.rows[0]?.task_name || null;
      const archived = await client.query(`
        with moved as (
          delete from master_checklist
           where task_id = $1 and status = 'Done'
          returning occurrence_key, task_id, doer_email, planned_date,
                    actual_date, freq, status, created_at, updated_at
        )
        insert into archive (occurrence_key, task_id, doer_email, planned_date,
                             actual_date, freq, status, created_at, updated_at, task_name)
        select m.*, $2 from moved m
        returning id
      `, [req.params.id, taskName]);

      const r = await client.query(
        'delete from tasks where task_id = $1 returning task_id',
        [req.params.id]
      );
      if (r.rowCount === 0) return null;
      return { task_id: r.rows[0].task_id, archivedDone: archived.rowCount };
    });

    if (!result) return res.status(404).json({ error: 'Task not found', code: 404 });
    invalidateTasks();
    invalidateMaster();
    res.json({ deleted: result.task_id, archivedDone: result.archivedDone });
  } catch (e) { next(e); }
});

module.exports = router;
