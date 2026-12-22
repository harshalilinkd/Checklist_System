// Completing an occurrence. Completion is permanent: the UPDATE only touches
// rows that are not already Done, so a retry, double-click or replayed offline
// click can never move an existing actual_date (which would silently turn an
// on-time completion into a late one).

const { TODAY_SQL, APP_TZ } = require('../db');

// How far back a non-admin may date a completion. Covers a click made on a
// Saturday whose save only replays on Monday (plus one holiday). Admins may
// backdate freely to correct records; nobody may date into the future.
const MAX_USER_BACKDATE_DAYS = 3;

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;

function todayIsoInAppTz() {
  return new Date().toLocaleDateString('en-CA', { timeZone: APP_TZ });
}

// → { ok: true, date }   (date null = let the DB use today)
// → { ok: false, error }
function resolveActualDate(requested, todayIso, isAdmin) {
  if (requested == null || requested === '') return { ok: true, date: null };
  const valid = typeof requested === 'string' && ISO_RE.test(requested)
    && new Date(requested + 'T00:00:00Z').toISOString().slice(0, 10) === requested;
  if (!valid) return { ok: false, error: 'actual_date must be a real date in YYYY-MM-DD format' };
  if (requested > todayIso) return { ok: false, error: 'actual_date cannot be in the future' };
  if (!isAdmin) {
    const min = new Date(Date.parse(todayIso + 'T00:00:00Z') - MAX_USER_BACKDATE_DAYS * DAY_MS).toISOString().slice(0, 10);
    if (requested < min) return { ok: false, error: `actual_date can be at most ${MAX_USER_BACKDATE_DAYS} days in the past` };
  }
  return { ok: true, date: requested };
}

// query: (text, params) => Promise<pg result>
// → { row, alreadyDone }   row is null when the occurrence doesn't exist.
async function markOccurrenceDone(query, occurrenceKey, actualDate) {
  const r = await query(
    `update master_checklist
        set status = 'Done',
            actual_date = coalesce($2::date, ${TODAY_SQL})
      where occurrence_key = $1 and status <> 'Done'
      returning occurrence_key, status, actual_date`,
    [occurrenceKey, actualDate]
  );
  if (r.rowCount) return { row: r.rows[0], alreadyDone: false };
  const cur = await query(
    'select occurrence_key, status, actual_date from master_checklist where occurrence_key = $1',
    [occurrenceKey]
  );
  return { row: cur.rows[0] || null, alreadyDone: cur.rowCount > 0 };
}

module.exports = { resolveActualDate, markOccurrenceDone, todayIsoInAppTz, MAX_USER_BACKDATE_DAYS };
