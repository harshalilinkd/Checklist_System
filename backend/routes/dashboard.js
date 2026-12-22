// GET /api/dashboard/summary?from=YYYY-MM-DD&to=YYYY-MM-DD   (admin only)
//
// Exact per-doer counts for the Dashboard over ANY period, aggregated in SQL
// from master_checklist + archive. The Dashboard used to compute its KPIs from
// the bootstrap window (today-10..today+30), so late completions older than
// 10 days silently vanished and On-Time % read 100%. Buckets mirror
// lib/perf.js classify() — keep the two in sync.

const express = require('express');
const { query, TODAY_SQL } = require('../db');
const { requireAdmin } = require('../auth');
const { todayIsoInAppTz } = require('../lib/mark-done');

const router = express.Router();
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

router.get('/summary', requireAdmin, async (req, res, next) => {
  try {
    const { from, to } = req.query;
    if (!ISO_RE.test(from || '') || !ISO_RE.test(to || '') || from > to) {
      return res.status(400).json({ error: 'from and to (YYYY-MM-DD, from <= to) required', code: 400 });
    }
    const r = await query(`
      with c as (
        select doer_email, planned_date, actual_date, status, freq
          from master_checklist where planned_date between $1 and $2
        union all
        select doer_email, planned_date, actual_date, status, freq
          from archive where planned_date between $1 and $2
      ), t as (select ${TODAY_SQL} as today)
      select c.doer_email as email,
             count(*) filter (where c.status =  'Done' and coalesce(c.actual_date, c.planned_date) <= c.planned_date)::int as on_time,
             count(*) filter (where c.status =  'Done' and c.actual_date > c.planned_date)::int                           as late,
             coalesce(sum(c.actual_date - c.planned_date)
                      filter (where c.status = 'Done' and c.actual_date > c.planned_date), 0)::int                       as late_days,
             count(*) filter (where c.status <> 'Done' and c.planned_date <  t.today)::int                               as overdue,
             count(*) filter (where c.status <> 'Done' and c.planned_date =  t.today)::int                               as open_today,
             count(*) filter (where c.status =  'Done' and c.planned_date =  t.today)::int                               as done_today,
             count(*) filter (where c.status <> 'Done' and c.planned_date >  t.today)::int                               as not_due,
             count(*) filter (where c.status <> 'Done' and c.planned_date >  t.today
                                and c.planned_date <= t.today + 7 and coalesce(c.freq, '') <> 'D')::int                  as upcoming
        from c cross join t
       group by c.doer_email
       order by c.doer_email`, [from, to]);
    res.json({ period: { from, to, today: todayIsoInAppTz() }, doers: r.rows });
  } catch (e) { next(e); }
});

module.exports = router;
