// Exercises the REAL mark-done / session code from frontend/index.html in a
// sandbox: Supabase auth, fetch, localStorage and the clock are stubbed.
// No network, no DB.
//
// Usage:  node scripts/test-frontend-done.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');

// Pull one top-level declaration out of the inline <script> by name.
function extract(name) {
  const cStart = html.search(new RegExp(`^const ${name} = `, 'm'));
  if (cStart >= 0) {                                // const … ; (may span lines)
    let i = cStart;
    for (let d = 0; i < html.length; i++) {
      const ch = html[i];
      if ('([{'.includes(ch)) d++;
      else if (')]}'.includes(ch)) d--;
      else if (ch === ';' && d === 0) break;
    }
    return html.slice(cStart, i + 1);
  }
  const start = html.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`not found in index.html: ${name}`);
  let i = html.indexOf('(', start);
  for (let p = 0; i < html.length; i++) {          // skip the parameter list
    if (html[i] === '(') p++;
    else if (html[i] === ')' && --p === 0) break;
  }
  i = html.indexOf('{', i);
  for (let b = 0; i < html.length; i++) {          // match the body braces
    if (html[i] === '{') b++;
    else if (html[i] === '}' && --b === 0) break;
  }
  return html.slice(start, i + 1);
}

const NAMES = ['istIso', 'todayIso', 'addDaysIso', 'api', 'PENDING_DONE_KEY', 'loadPendingDone',
  'savePendingDone', 'queuePendingDone', 'unqueuePendingDone', 'isTransientError', 'postDone',
  'flushPendingDone', 'markDone', 'isMyPending', 'applyPendingDone', 'settleSavedRow',
  'liveStatus', 'restampStatuses', 'checkNewDay', 'masterActionHtml'];
const SRC = NAMES.map(extract).join('\n');

const at = (iso) => Date.parse(iso);
function fakeDate(nowMs) {
  return class extends Date {
    constructor(...a) { if (a.length) super(...a); else super(nowMs); }
    static now() { return nowMs; }
  };
}
const res = (status, body = {}) => ({ status, ok: status >= 200 && status < 300, statusText: String(status), json: async () => body });

function sandbox({ now, getSessionTok = null, refreshTok = null, server, store = {}, row, user = 'u@x' }) {
  const calls = { fetch: [], logout: 0, toasts: [], sticky: [], bootstraps: 0 };
  const sb = {
    Date: fakeDate(now),
    state: { session: { access_token: 'LOGIN-TOKEN' }, user: { email: user }, master: row ? [row] : [] },
    supabase: { auth: {
      getSession: async () => ({ data: { session: getSessionTok ? { access_token: getSessionTok } : null } }),
      refreshSession: async () => ({ data: { session: refreshTok ? { access_token: refreshTok } : null } }),
    } },
    fetch: async (url, opts) => { calls.fetch.push({ url, opts, body: JSON.parse(opts.body || '{}') }); return server(url, opts); },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    API_BASE: '',
    showTopLoader() {}, hideTopLoader() {}, beginBusy() {}, endBusy() {}, renderMaster() {}, invalidateDash() {}, updateUnsavedBanner() {}, switchView() {},
    refreshBootstrap: async () => { calls.bootstraps++; },
    logout() { calls.logout++; },
    toast(m, k) { calls.toasts.push([k, m]); },
    stickyToast(m) { calls.sticky.push(m); },
    escapeHtml: s => s,
  };
  vm.createContext(sb);
  vm.runInContext(SRC, sb);
  const run = (code) => vm.runInContext(code, sb);
  return { sb, calls, store, run };
}
const auth = (c) => c.opts.headers.Authorization;
// Values built inside the sandbox have that realm's prototypes; normalize.
const plain = (v) => JSON.parse(JSON.stringify(v));
const newRow = () => ({ occurrence_key: 'K1', status: 'Today', actual_date: null, planned_date: '2026-12-10', task_name: 'Daily report' });

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log('  PASS', name); }
  catch (e) { failures++; console.log('  FAIL', name, '\n        ', e.message); }
}

(async () => {
  console.log('\ndates are IST');
  await check('todayIso() at 01:30 IST is the IST date, not the UTC one', () => {
    const { run } = sandbox({ now: at('2026-12-22T20:00:00Z'), server: () => res(200) });
    assert.strictEqual(run('todayIso()'), '2026-12-23');
    assert.strictEqual(run('addDaysIso(1)'), '2026-12-24');
    assert.strictEqual(run('addDaysIso(-1)'), '2026-12-22');
  });
  await check('todayIso() in the IST afternoon', () => {
    const { run } = sandbox({ now: at('2026-12-22T10:00:00Z'), server: () => res(200) });
    assert.strictEqual(run('todayIso()'), '2026-12-22');
  });

  console.log('\nsession handling on mark-done');
  await check('uses the fresh session token, not the expired login-time token', async () => {
    const { calls, run, sb } = sandbox({
      now: at('2026-12-10T11:00:00Z'), getSessionTok: 'FRESH', row: newRow(),
      server: (u, o) => o.headers.Authorization === 'Bearer FRESH' ? res(200, { status: 'Done', actual_date: '2026-12-10' }) : res(401),
    });
    await run("markDone('K1')");
    assert.strictEqual(auth(calls.fetch[0]), 'Bearer FRESH');
    assert.strictEqual(calls.logout, 0);
    assert.strictEqual(sb.state.master[0].status, 'Done');
    assert.deepStrictEqual(plain(run('loadPendingDone()')), []);
  });
  await check('401 → refresh → retry succeeds, user is NOT logged out', async () => {
    const { calls, run, sb } = sandbox({
      now: at('2026-12-10T11:00:00Z'), getSessionTok: 'STALE', refreshTok: 'NEW', row: newRow(),
      server: (u, o) => o.headers.Authorization === 'Bearer NEW' ? res(200, { status: 'Done', actual_date: '2026-12-10' }) : res(401),
    });
    await run("markDone('K1')");
    assert.deepStrictEqual(calls.fetch.map(auth), ['Bearer STALE', 'Bearer NEW']);
    assert.strictEqual(calls.logout, 0);
    assert.strictEqual(sb.state.master[0].status, 'Done');
  });

  console.log('\noffline / failed save');
  const store = {};
  await check('network failure keeps the tick and queues the click date', async () => {
    const { calls, run, sb } = sandbox({
      now: at('2026-12-10T11:00:00Z'), getSessionTok: 'FRESH', row: newRow(), store,
      server: () => { throw new TypeError('Failed to fetch'); },
    });
    await run("markDone('K1')");
    assert.strictEqual(sb.state.master[0].status, 'Done');
    assert.deepStrictEqual(plain(run('loadPendingDone()')), [{ key: 'K1', date: '2026-12-10', user: 'u@x' }]);
    assert.strictEqual(calls.sticky.length, 1);
    assert.strictEqual(calls.logout, 0);
  });
  await check('next-day replay records the ORIGINAL click date (on time, not +1d)', async () => {
    const { calls, run } = sandbox({
      now: at('2026-12-11T04:00:00Z'), getSessionTok: 'FRESH', store,
      server: () => res(200, { status: 'Done', actual_date: '2026-12-10' }),
    });
    const saved = await run('flushPendingDone()');
    assert.strictEqual(saved, 1);
    assert.strictEqual(calls.fetch[0].body.actual_date, '2026-12-10');
    assert.deepStrictEqual(plain(run('loadPendingDone()')), []);
  });
  await check('dated replay refused (400) → re-sent undated so the completion is never lost', async () => {
    const s = {};
    const { calls, run } = sandbox({
      now: at('2026-12-20T04:00:00Z'), getSessionTok: 'FRESH', store: s,
      server: (u, o) => JSON.parse(o.body || '{}').actual_date ? res(400, { error: 'too old' }) : res(200, { status: 'Done', actual_date: '2026-12-20' }),
    });
    run("queuePendingDone('K9', '2026-12-10')");
    assert.strictEqual(await run('flushPendingDone()'), 1);
    assert.deepStrictEqual(calls.fetch.map(c => c.body.actual_date), ['2026-12-10', undefined]);
    assert.deepStrictEqual(plain(run('loadPendingDone()')), []);
  });
  await check('legacy queue entries (plain keys) still replay', async () => {
    const s = { pendingDone: JSON.stringify(['OLDKEY']) };
    const { calls, run } = sandbox({ now: at('2026-12-20T04:00:00Z'), getSessionTok: 'FRESH', store: s, server: () => res(200, { status: 'Done' }) });
    assert.strictEqual(await run('flushPendingDone()'), 1);
    assert.ok(calls.fetch[0].url.includes('OLDKEY'));
  });

  console.log('\nserver responses');
  await check('server says already Done → show the server\'s actual_date', async () => {
    const { run, sb } = sandbox({
      now: at('2026-12-11T04:00:00Z'), getSessionTok: 'FRESH', row: newRow(),
      server: () => res(200, { status: 'Done', actual_date: '2026-12-10', alreadyDone: true }),
    });
    await run("markDone('K1')");
    assert.strictEqual(sb.state.master[0].actual_date, '2026-12-10');
  });
  await check('real rejection (403) reverts the tick and drops it from the queue', async () => {
    const { run, sb } = sandbox({
      now: at('2026-12-10T11:00:00Z'), getSessionTok: 'FRESH', row: newRow(),
      server: () => res(403, { error: 'Not your task' }),
    });
    await run("markDone('K1')");
    assert.strictEqual(sb.state.master[0].status, 'Today');
    assert.deepStrictEqual(plain(run('loadPendingDone()')), []);
  });

  console.log('\nnew day in a tab that stays open');
  const dayRow = (planned_date, status, freq = 'D') => ({ occurrence_key: 'K' + planned_date, status, actual_date: null, planned_date, freq });
  await check('labels follow the calendar, not the day the page was loaded', () => {
    const { run, sb } = sandbox({ now: at('2026-12-23T04:00:00Z'), server: () => res(200) });
    sb.state.master = [
      { ...dayRow('2026-12-21', 'Done'), actual_date: '2026-12-21' },
      dayRow('2026-12-22', 'Today'), dayRow('2026-12-23', 'Scheduled'), dayRow('2026-12-24', 'Scheduled'),
      dayRow('2026-12-30', 'Scheduled', 'W'), dayRow('2026-12-31', 'Scheduled', 'W'),
    ];
    run('restampStatuses(state.master)');
    assert.deepStrictEqual(plain(sb.state.master.map(r => r.status)), ['Done', 'Delayed', 'Today', 'Scheduled', 'Upcoming Focus', 'Scheduled']);
  });
  await check('date changed → reloads from the server once; same day → does nothing', async () => {
    const { run, sb, calls } = sandbox({ now: at('2026-12-23T04:00:00Z'), getSessionTok: 'FRESH', server: () => res(200) });
    sb.state.loadedDay = '2026-12-23';
    await run('checkNewDay()');
    assert.strictEqual(calls.bootstraps, 0);
    sb.state.loadedDay = '2026-12-22';
    await Promise.all([run('checkNewDay()'), run('checkNewDay()')]);
    assert.strictEqual(calls.bootstraps, 1);
  });

  console.log('\nnever show an unsaved task as completed');
  await check('failed save is labelled "Not saved", not "Completed"', async () => {
    const { run, sb } = sandbox({ now: at('2026-12-10T11:00:00Z'), getSessionTok: 'FRESH', row: newRow(), server: () => { throw new TypeError('Failed to fetch'); } });
    await run("markDone('K1')");
    const html = run('masterActionHtml(state.master[0])');
    assert.ok(/Not saved/.test(html) && !/Completed/.test(html), html);
  });
  await check('200 without a confirmed Done does not count as saved', async () => {
    const { run, sb } = sandbox({ now: at('2026-12-10T11:00:00Z'), getSessionTok: 'FRESH', row: newRow(), server: () => res(200, { alreadyDone: false }) });
    await run("markDone('K1')");
    assert.strictEqual(plain(run('loadPendingDone()')).length, 1);
    assert.ok(!/Completed/.test(run('masterActionHtml(state.master[0])')));
  });
  await check('retry that succeeds turns the row into Completed', async () => {
    let up = false;
    const { run, sb } = sandbox({ now: at('2026-12-10T11:00:00Z'), getSessionTok: 'FRESH', row: newRow(),
      server: () => { if (!up) throw new TypeError('Failed to fetch'); return res(200, { status: 'Done', actual_date: '2026-12-10' }); } });
    await run("markDone('K1')");
    up = true;
    assert.strictEqual(await run('flushPendingDone()'), 1);
    assert.ok(/Completed/.test(run('masterActionHtml(state.master[0])')));
  });

  await check('list refreshed while a save is in flight → the new row still ends up Completed', async () => {
    let answer; const gate = new Promise(r => { answer = r; });
    const { run, sb } = sandbox({ now: at('2026-12-10T11:00:00Z'), getSessionTok: 'FRESH', row: newRow(),
      server: async () => { await gate; return res(200, { status: 'Done', actual_date: '2026-12-10' }); } });
    const p = run("markDone('K1')");
    sb.state.master = run('applyPendingDone')([newRow()]);
    answer(); await p;
    assert.ok(/Completed/.test(run('masterActionHtml(state.master[0])')));
  });

  console.log('\nqueue safety');
  await check('another person signing in on the same browser does not discard queued work', async () => {
    const s = { pendingDone: JSON.stringify([{ key: 'K1', date: '2026-12-10', user: 'first@x' }, 'OLDKEY']) };
    const { run, calls } = sandbox({ now: at('2026-12-10T12:00:00Z'), getSessionTok: 'FRESH', store: s, user: 'second@x', server: () => res(403, { error: 'Not your task' }) });
    await run('flushPendingDone()');
    assert.strictEqual(calls.fetch.length, 1);                 // only the entry with no recorded owner is tried
    assert.strictEqual(plain(run('loadPendingDone()')).length, 2);
    await run('flushPendingDone()');
    assert.strictEqual(calls.fetch.length, 1);                 // …and not again for this user
  });
  await check('one task the server cannot save does not block the ones behind it', async () => {
    const s = { pendingDone: JSON.stringify([{ key: 'BAD', date: '2026-12-10', user: 'u@x' }, { key: 'GOOD', date: '2026-12-10', user: 'u@x' }]) };
    const { run } = sandbox({ now: at('2026-12-10T12:00:00Z'), getSessionTok: 'FRESH', store: s, server: (u) => u.includes('BAD') ? res(500, { error: 'x' }) : res(200, { status: 'Done', actual_date: '2026-12-10' }) });
    assert.strictEqual(await run('flushPendingDone()'), 1);
    assert.deepStrictEqual(plain(run('loadPendingDone()')).map(e => e.key), ['BAD']);
  });
  await check('a permanently rejected completion is reported, not dropped silently', async () => {
    const s = { pendingDone: JSON.stringify([{ key: 'GONE', date: '2026-12-10', user: 'u@x' }]) };
    const { run, calls } = sandbox({ now: at('2026-12-10T12:00:00Z'), getSessionTok: 'FRESH', store: s, server: () => res(404, { error: 'Occurrence not found' }) });
    await run('flushPendingDone()');
    assert.strictEqual(plain(run('loadPendingDone()')).length, 0);
    assert.strictEqual(calls.sticky.length, 1);
  });

  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
