// One performance vocabulary for the Dashboard and the Scorecard, so the two
// pages always agree. Every occurrence in a period lands in exactly one bucket:
//
//   onTime    — Done, actual_date on or before planned_date
//   late      — Done, actual_date after planned_date
//   overdue   — not Done, planned before today          (counts against the doer)
//   openToday — not Done, planned today                 (not late yet)
//   notDue    — not Done, planned after today           (excluded from every %)
//
// "Due" = onTime + late + overdue + openToday. Percentages are shares of DUE
// tasks, so on time + late + not done (+ pending today) add up to 100%:
//   On-time %    = onTime / due                  — a task never done isn't "on time"
//   Delayed      = late + overdue                — done late or not done at all
//   Completion % = (onTime + late) / due         — never penalises future tasks
// (Only the Reliability score's on-time part uses onTime / done — "quality of
// what got done" — because its throughput part already counts undone tasks.)

function classify(r, today) {
  if (r.status === 'Done') return (r.actual_date || r.planned_date) <= r.planned_date ? 'onTime' : 'late';
  if (r.planned_date < today) return 'overdue';
  if (r.planned_date === today) return 'openToday';
  return 'notDue';
}

function daysLate(r) {
  return Math.round((Date.parse(r.actual_date) - Date.parse(r.planned_date)) / 86400000);
}

// Rounded percent that never claims 100% (or 0%) unless it really is — so
// "1 late out of 248" reads 99%, not a misleading 100%.
function pct(n, d) {
  if (!d) return 0;
  if (n === d) return 100;
  if (n === 0) return 0;
  return Math.min(99, Math.max(1, Math.round((n / d) * 100)));
}

// The period a report compares against: the previous calendar month when
// [from, to] is exactly one calendar month (Dec → Nov), otherwise the same
// number of days immediately before `from`. Dates are ISO strings; math is on
// UTC midnights so it's timezone-independent.
function previousPeriod(from, to) {
  const DAY = 86400000;
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const f = Date.parse(from), t = Date.parse(to);
  const fd = new Date(f), td = new Date(t);
  const isWholeMonth = fd.getUTCDate() === 1 && new Date(t + DAY).getUTCDate() === 1
    && fd.getUTCFullYear() === td.getUTCFullYear() && fd.getUTCMonth() === td.getUTCMonth();
  if (isWholeMonth) return { from: iso(Date.UTC(fd.getUTCFullYear(), fd.getUTCMonth() - 1, 1)), to: iso(f - DAY) };
  const days = Math.round((t - f) / DAY) + 1;
  return { from: iso(f - days * DAY), to: iso(f - DAY) };
}

module.exports = { classify, daysLate, pct, previousPeriod };
