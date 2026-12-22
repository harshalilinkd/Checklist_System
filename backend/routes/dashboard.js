// GET /api/dashboard/summary?from=YYYY-MM-DD&to=YYYY-MM-DD   (admin only)
//
// Exact per-doer counts for the Dashboard over ANY period, aggregated in SQL
// from master_checklist + archive. The Dashboard used to compute its KPIs from
// the bootstrap window (today-10..today+30), so late completions older than
// 10 days silently vanished and On-Time % read 100%. Buckets mirror
// lib/perf.js classify() — keep the two in sync.
//
// Also returns the same counts for the previous period (lib/perf.js
// previousPeriod — previous calendar month, or the same number of days
// before) so the tiles can show "vs previous period".

const express = require('express');
const { query, TODAY_SQL } = require('../db');
const { requireAdmin } = require('../auth');
const { todayIsoInAppTz } = require('../lib/mark-done');
const { previousPeriod } = require('../lib/perf');

const router = express.Router();
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

router.get('/summary', requireAdmin, async (req, res, next) => {
  try {
    const { from, to } = req.query;
    if (!ISO_RE.test(from || '') || !ISO_RE.test(to || '') || from > to) {
      return res.status(400).json({ error: 'from and to (YYYY-MM-DD, from <= to) required', code: 400 });
    }
    const prev = previousPeriod(from, to);   // always ends the day before `from`
    const countsQ = query(`
      with c as (
        select doer_email, planned_date, actual_date, status, freq
          from master_checklist where planned_date between $3 and $2
        union all
        select doer_email, planned_date, actual_date, status, freq
          from archive where planned_date between $3 and $2
      ), t as (select ${TODAY_SQL} as today)
      select case when c.planned_date >= $1 then 'cur' else 'prev' end as bucket,
             c.doer_email as email,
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
       group by 1, 2
       order by 2`, [from, to, prev.from]);   // runs in parallel with the day query below

    // Day view per person: of the days that had tasks due, how many had every
    // task done on time and how many had at least one late or not-done task
    // ("12 tasks late" can be one bad day or a pattern — this tells which).
    // A day today with tasks still open is neither (in progress).
    const daysQ = query(`
      with c as (
        select doer_email, planned_date, actual_date, status
          from master_checklist where planned_date between $3 and $2
        union all
        select doer_email, planned_date, actual_date, status
          from archive where planned_date between $3 and $2
      ), t as (select ${TODAY_SQL} as today),
      days as (
        select case when c.planned_date >= $1 then 'cur' else 'prev' end as bucket,
               c.doer_email, c.planned_date,
               bool_or(c.status = 'Done' and c.actual_date > c.planned_date)
                 or bool_or(c.status <> 'Done' and c.planned_date < t.today)                     as delayed,
               bool_and(c.status = 'Done' and coalesce(c.actual_date, c.planned_date) <= c.planned_date) as clean
          from c cross join t
         where c.status = 'Done' or c.planned_date <= t.today          -- due tasks only
         group by 1, 2, 3
      )
      select bucket, doer_email as email,
             count(*)::int                                  as work_days,
             count(*) filter (where clean)::int             as clean_days,
             count(*) filter (where delayed)::int           as delayed_days,
             coalesce(array_agg(planned_date::text order by planned_date) filter (where delayed), '{}') as delayed_dates
        from days
       group by 1, 2`, [from, to, prev.from]);
    const [r, d] = await Promise.all([countsQ, daysQ]);
    const dayStats = new Map(d.rows.map(x => [`${x.bucket}|${x.email}`, x]));
    const NO_DAYS = { work_days: 0, clean_days: 0, delayed_days: 0, delayed_dates: [] };

    const pick = (bucket) => r.rows.filter(x => x.bucket === bucket).map(({ bucket: _, ...row }) => {
      const { work_days, clean_days, delayed_days, delayed_dates } = dayStats.get(`${bucket}|${row.email}`) || NO_DAYS;
      return { ...row, work_days, clean_days, delayed_days, delayed_dates };
    });
    res.json({
      period: { from, to, today: todayIsoInAppTz() },
      doers: pick('cur'),
      previous: { ...prev, doers: pick('prev') },
    });
  } catch (e) { next(e); }
});

module.exports = router;
