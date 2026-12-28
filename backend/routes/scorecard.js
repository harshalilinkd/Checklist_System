// GET /api/scorecard/:email?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// Returns a monthly-style performance scorecard for one doer.
// Admin can view any doer; non-admin can view only themselves.
// Data is sourced from master_checklist + archive (UNIONed) so historical
// months (with archived Done rows) are included.
//
// Every count uses the shared buckets in lib/perf.js (onTime / late / overdue /
// openToday / notDue), so the Scorecard and Dashboard always agree. Note the
// stored `status` is only ever 'Done' or 'Scheduled' — "Delayed" is derived
// from dates, never read from the column.

const express = require('express');
const { query } = require('../db');
const { classify, daysLate, pct, previousPeriod } = require('../lib/perf');
const { todayIsoInAppTz } = require('../lib/mark-done');

const router = express.Router();

// Date math on UTC midnights so month boundaries don't shift with the
// server's timezone (local dev runs in IST, Vercel in UTC).
const toIso = (d) => d.toISOString().slice(0, 10);
const utc = (y, m, day) => new Date(Date.UTC(y, m, day));
const DAY_MS = 86400000;
// A best streak of this many all-on-time working days earns full Consistency
// marks (≈ one working month).
const STREAK_FULL_DAYS = 20;
// Risk areas list only tasks done on time less often than this (%); a task at
// or above it is never shown as a risk, and a task below it never as a strength.
const RISK_BELOW_PCT = 60;

function emptyCounts() {
  return { total: 0, onTime: 0, late: 0, overdue: 0, openToday: 0, notDue: 0, lateDays: 0 };
}
function tally(c, r, today) {
  const bucket = classify(r, today);
  c.total++;
  c[bucket]++;
  if (bucket === 'late') c.lateDays += daysLate(r);
}

function computeKpis(rows, today) {
  const c = emptyCounts();
  for (const r of rows) tally(c, r, today);
  const done = c.onTime + c.late;
  const due = done + c.overdue + c.openToday;
  return {
    total: c.total, due, notDue: c.notDue, done,
    onTime: c.onTime, late: c.late, overdue: c.overdue, openToday: c.openToday,
    delayed: c.late + c.overdue,
    onTimePct: pct(c.onTime, due),
    delayedPct: pct(c.late + c.overdue, due),
    completionPct: pct(done, due),
    avgDelayDays: c.late ? +(c.lateDays / c.late).toFixed(1) : 0,
  };
}

router.get('/:email', async (req, res, next) => {
  try {
    const email = req.params.email.toLowerCase();
    if (!req.user.isAdmin && req.user.email !== email) {
      return res.status(403).json({ error: 'Forbidden', code: 403 });
    }
    const { from, to } = req.query;
    if (!from || !to) {
      return res.status(400).json({ error: 'from and to query params required (YYYY-MM-DD)', code: 400 });
    }

    const today = todayIsoInAppTz();
    const fromD = new Date(from);
    const toD = new Date(to);
    const periodDays = Math.round((toD - fromD) / DAY_MS) + 1;

    // Previous period: previous calendar month for a whole-month period,
    // otherwise the same number of days immediately before (shared with the
    // Dashboard so both pages compare against the same window).
    const { from: prevFrom, to: prevTo } = previousPeriod(from, to);

    // 6-month trend window — last 6 calendar months ending at the period's `to`
    const sixMonthFrom = toIso(utc(toD.getUTCFullYear(), toD.getUTCMonth() - 5, 1));
    const overallFrom = prevFrom < sixMonthFrom ? prevFrom : sixMonthFrom;

    // Doer info
    const doerR = await query('select id, name, email, department from doers where email = $1', [email]);
    if (doerR.rowCount === 0) return res.status(404).json({ error: 'Doer not found', code: 404 });
    const doer = doerR.rows[0];

    // Pull master + archive rows for the doer over the union of all windows we need
    const rowsR = await query(`
      with combined as (
        select planned_date, actual_date, status, task_id, freq
          from master_checklist
         where doer_email = $1 and planned_date between $2 and $3
        union all
        select planned_date, actual_date, status, task_id, freq
          from archive
         where doer_email = $1 and planned_date between $2 and $3
      )
      select c.*, t.task_name
        from combined c
        left join tasks t on t.task_id = c.task_id
    `, [email, overallFrom, to]);

    const allRows = rowsR.rows;

    const periodRows = allRows.filter(r => r.planned_date >= from && r.planned_date <= to);
    const prevRows   = allRows.filter(r => r.planned_date >= prevFrom && r.planned_date <= prevTo);

    const kpis = computeKpis(periodRows, today);
    const prevKpis = computeKpis(prevRows, today);

    // Streak — consecutive WORKING DAYS on which every task due that day was
    // done on time. A day with any late or overdue task breaks the run. Days
    // with nothing due (Sundays, holidays, future dates) are skipped without
    // breaking it; today counts only once all of today's tasks are done.
    const days = new Map();   // planned_date → { clean, open }
    for (const r of periodRows) {
      const bucket = classify(r, today);
      if (bucket === 'notDue') continue;
      const d = days.get(r.planned_date) || { clean: true, open: false };
      if (bucket === 'late' || bucket === 'overdue') d.clean = false;
      if (bucket === 'openToday') d.open = true;
      days.set(r.planned_date, d);
    }
    let bestStreak = 0, runningStreak = 0;
    for (const date of [...days.keys()].sort()) {
      const d = days.get(date);
      if (!d.clean) { runningStreak = 0; continue; }
      if (d.open) continue;   // today, still in progress — neither counts nor breaks
      runningStreak++;
      if (runningStreak > bestStreak) bestStreak = runningStreak;
    }
    kpis.bestStreak = bestStreak;        // days
    kpis.currentStreak = runningStreak;  // days, ending at the latest due day

    // 6-month trend
    const trend6Months = [];
    for (let i = 5; i >= 0; i--) {
      const start = utc(toD.getUTCFullYear(), toD.getUTCMonth() - i, 1);
      const monthStart = toIso(start);
      const monthEnd = toIso(utc(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
      const k = computeKpis(allRows.filter(r => r.planned_date >= monthStart && r.planned_date <= monthEnd), today);
      trend6Months.push({
        month: monthStart.slice(0, 7),
        label: start.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }),
        onTimePct: k.onTimePct,
        onTime: k.onTime,
        late: k.late,
        overdue: k.overdue,
        done: k.done,
        due: k.due,
        total: k.total,
      });
    }

    // Daily breakdown for the selected period (filled with zeros for empty days).
    // Includes avgDelayDays and lastActualDate for heatmap cell details.
    const dailyMap = new Map();
    for (const r of periodRows) {
      let d = dailyMap.get(r.planned_date);
      if (!d) dailyMap.set(r.planned_date, d = { ...emptyCounts(), lastActualDate: null });
      tally(d, r, today);
      if (r.actual_date && (!d.lastActualDate || r.actual_date > d.lastActualDate)) d.lastActualDate = r.actual_date;
    }
    const dailyBreakdown = [];
    for (let t = new Date(fromD); t <= toD; t = new Date(t.getTime() + DAY_MS)) {
      const iso = toIso(t);
      const c = dailyMap.get(iso) || emptyCounts();
      dailyBreakdown.push({
        date: iso, total: c.total, done: c.onTime + c.late, onTime: c.onTime, late: c.late,
        overdue: c.overdue, openToday: c.openToday, notDue: c.notDue,
        delayed: c.late + c.overdue,
        avgDelayDays: c.late ? +(c.lateDays / c.late).toFixed(1) : 0,
        lastActualDate: c.lastActualDate || null,
      });
    }

    // Frequency breakdown
    const freqMap = new Map();
    for (const r of periodRows) {
      const f = r.freq || '—';
      if (!freqMap.has(f)) freqMap.set(f, { freq: f, ...emptyCounts() });
      tally(freqMap.get(f), r, today);
    }
    const freqBreakdown = [...freqMap.values()]
      .map(f => ({
        freq: f.freq, total: f.total, done: f.onTime + f.late, onTime: f.onTime, late: f.late,
        overdue: f.overdue, openToday: f.openToday, notDue: f.notDue,
      }))
      .sort((a, b) => b.total - a.total);

    // Per-task counts. Percentages use DUE occurrences only, so tasks scheduled
    // later in the period don't drag a task down.
    const taskMap = new Map();
    for (const r of periodRows) {
      if (!taskMap.has(r.task_id)) taskMap.set(r.task_id, { task_id: r.task_id, task_name: r.task_name, ...emptyCounts() });
      tally(taskMap.get(r.task_id), r, today);
    }
    const tasks = [...taskMap.values()].map(t => {
      const done = t.onTime + t.late;
      const due = done + t.overdue + t.openToday;
      return {
        task_id: t.task_id, task_name: t.task_name, count: t.total, due, done,
        onTime: t.onTime, late: t.late, overdue: t.overdue, openToday: t.openToday,
        donePct: pct(done, due),
        onTimePct: pct(t.onTime, due),   // share of due occurrences done on time
      };
    });
    const topTasks = [...tasks].sort((a, b) => b.count - a.count).slice(0, 5);

    // Strengths & weaknesses: tasks with ≥3 due occurrences, ranked by on-time
    // share. Risk areas = only tasks below RISK_BELOW_PCT on time (lowest
    // first); strengths come from the rest, so the two lists never overlap.
    const ranked = tasks.filter(t => t.due >= 3);
    const worstTasks = ranked.filter(t => t.onTimePct < RISK_BELOW_PCT)
      .sort((a, b) => a.onTimePct - b.onTimePct || b.due - a.due).slice(0, 3);
    const bestTasks  = ranked.filter(t => t.onTimePct >= RISK_BELOW_PCT)
      .sort((a, b) => b.onTimePct - a.onTimePct || b.due - a.due).slice(0, 3);

    // Reliability score: composite 0–100. Weighted blend:
    //   50% on-time quality (done on time ÷ done — undone tasks count in throughput)
    //   30% completion%  (done ÷ due — future tasks excluded)
    //   20% consistency  (best streak of all-on-time working days; 20 days = full)
    // Each part is rounded on its own and the score is their sum, so the three
    // bars shown in the UI always add up to the score exactly.
    const exactOnTime = kpis.done ? (kpis.onTime / kpis.done) * 100 : 0;
    const exactCompletion = kpis.due ? (kpis.done / kpis.due) * 100 : 0;
    const streakScore = Math.min(100, (kpis.bestStreak / STREAK_FULL_DAYS) * 100);
    kpis.reliabilityParts = {
      onTime:      Math.round(0.5 * exactOnTime),
      throughput:  Math.round(0.3 * exactCompletion),
      consistency: Math.round(0.2 * streakScore),
    };
    kpis.reliability = kpis.reliabilityParts.onTime + kpis.reliabilityParts.throughput + kpis.reliabilityParts.consistency;

    res.json({
      doer,
      period:        { from, to, today, label: `${from} → ${to}`, days: periodDays, streakFullDays: STREAK_FULL_DAYS, riskBelowPct: RISK_BELOW_PCT },
      kpis,
      previousMonth: { ...prevKpis, period: { from: prevFrom, to: prevTo } },
      trend6Months,
      dailyBreakdown,
      freqBreakdown,
      topTasks,
      bestTasks,
      worstTasks,
    });
  } catch (e) { next(e); }
});

module.exports = router;
