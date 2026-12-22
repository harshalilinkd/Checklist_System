// One performance vocabulary for the Dashboard and the Scorecard, so the two
// pages always agree. Every occurrence in a period lands in exactly one bucket:
//
//   onTime    — Done, actual_date on or before planned_date
//   late      — Done, actual_date after planned_date
//   overdue   — not Done, planned before today          (counts against the doer)
//   openToday — not Done, planned today                 (not late yet)
//   notDue    — not Done, planned after today           (excluded from every %)
//
// "Due" = onTime + late + overdue + openToday. Percentages:
//   On-time %    = onTime / (onTime + late)      — quality of what got done
//   Completion % = (onTime + late) / due         — never penalises future tasks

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

module.exports = { classify, daysLate, pct };
