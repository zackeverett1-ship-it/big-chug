// The Big Chug: shared storage for bets and the race, on Cloudflare D1.
// Needs two settings on the Pages project:
//   D1 database binding named DB
//   Secret (environment variable) named BOOKIE_PASSWORD
//
// GET  /api/state                      race + all bets
// POST /api/bet     {who,t,r|c,amt,sk} place a bet (sk = this phone's secret, proves ownership)
// POST /api/cancel  {id,sk}            cancel your own bet while betting is open
// POST /api/login   {pw}               check the bookie password
// POST /api/finish  {rid,sk}           a racer marks themself finished (server clock)
// POST /api/admin   {pw,op,...}        bookie only: op 'patch' {data}, 'mark' {rid,kind}, 'race' {data}, 'del' {id}, 'reset'
//
// Race updates are single SQL statements (json_set / json_remove), so finishes tapped at the
// same moment on different phones never overwrite each other.

const SEED = {
  racers: [
    { id: 'r0', name: 'Julian Castoro', scr: false },
    { id: 'r1', name: 'Tucker Hallowell', scr: false },
    { id: 'r2', name: 'tess', scr: false },
    { id: 'r3', name: 'Jake', scr: false },
    { id: 'r4', name: 'Caroline Noonan', scr: false },
    { id: 'r5', name: 'Sydney Ladner', scr: false },
    { id: 'r6', name: 'Tipu Shah', scr: false },
    { id: 'r7', name: 'G', scr: false },
    { id: 'r9', name: 'zack', scr: false },
  ],
  status: 'open', startedAt: 0, fin: {}, dq: {}, take: 0,
};
const PICKS = { W: 1, P: 1, S: 1, EX: 2, QU: 2, TR: 3, SU: 4 };
const STATUS = ['open', 'closed', 'racing', 'done'];
const MAX_BETS = 3000;

let ready = null;
function init(db) {
  ready ??= db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS race (id INTEGER PRIMARY KEY, data TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS bets (id TEXT PRIMARY KEY, who TEXT NOT NULL, t TEXT NOT NULL, r TEXT, c TEXT, amt REAL NOT NULL, owner TEXT NOT NULL, at INTEGER NOT NULL)'),
    db.prepare('INSERT OR IGNORE INTO race (id, data) VALUES (1, ?)').bind(JSON.stringify(SEED)),
  ]).catch(e => { ready = null; throw e; });
  return ready;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});
const fail = (error, status = 400) => json({ error }, status);

async function ownerOf(sk) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(sk)));
  return [...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function getRace(db) {
  const row = await db.prepare('SELECT data FROM race WHERE id = 1').first();
  return row ? JSON.parse(row.data) : SEED;
}

async function state(db) {
  const [race, rows] = await Promise.all([
    getRace(db),
    db.prepare('SELECT id, who, t, r, c, amt, owner, at FROM bets ORDER BY at').all(),
  ]);
  const bets = rows.results.map(b => ({
    id: b.id, who: b.who, t: b.t, amt: b.amt, by: b.owner, at: b.at,
    ...(PICKS[b.t] > 1 ? { c: JSON.parse(b.c || '[]') } : { r: b.r }),
  }));
  return { race, bets, now: Date.now() };
}

const RID = /^[a-z0-9]{1,20}$/i;
const finPath = rid => `$.fin."${rid}"`;
const dqPath = rid => `$.dq."${rid}"`;

// Record a finish at the server's clock, only if the race is on and they haven't finished or been DQ'd.
async function markFinished(db, rid) {
  const res = await db.prepare(
    `UPDATE race SET data = json_set(data, ?1, ?2 - json_extract(data, '$.startedAt'))
     WHERE id = 1 AND json_extract(data, '$.status') = 'racing'
       AND json_extract(data, ?1) IS NULL AND json_extract(data, ?3) IS NULL`,
  ).bind(finPath(rid), Date.now(), dqPath(rid)).run();
  return res.meta.changes > 0;
}

function checkPw(env, pw) {
  const real = env.BOOKIE_PASSWORD;
  if (!real) return 'The bookie password isn\'t set up on Cloudflare yet.';
  if (typeof pw !== 'string' || pw !== real) return 'Wrong password.';
  return null;
}

function cleanRace(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.racers) || d.racers.length > 40) return null;
  const racers = d.racers.map(r => ({
    id: String(r?.id || '').slice(0, 20), name: String(r?.name || '').trim().slice(0, 30), scr: !!r?.scr,
  })).filter(r => r.id && r.name);
  const nums = o => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {})
    .filter(([, v]) => Number.isFinite(+v)).slice(0, 40).map(([k, v]) => [String(k).slice(0, 20), +v]));
  const flags = o => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {})
    .filter(([, v]) => v).slice(0, 40).map(([k]) => [String(k).slice(0, 20), true]));
  return {
    racers,
    status: STATUS.includes(d.status) ? d.status : 'open',
    startedAt: Number.isFinite(+d.startedAt) ? +d.startedAt : 0,
    fin: nums(d.fin), dq: flags(d.dq),
    take: Math.min(50, Math.max(0, +d.take || 0)),
  };
}

export async function onRequest({ request, env, params }) {
  const db = env.DB;
  if (!db) return fail('The database isn\'t connected yet. Add a D1 binding named DB in the Pages settings.', 500);
  await init(db);
  const path = (params.path || []).join('/');
  const method = request.method;

  if (method === 'GET' && path === 'state') return json(await state(db));
  if (method !== 'POST') return fail('Not found.', 404);

  let body;
  try { body = await request.json(); } catch { return fail('Bad request.'); }
  if (!body || typeof body !== 'object') return fail('Bad request.');

  if (path === 'bet') {
    const race = await getRace(db);
    if (race.status !== 'open') return fail('Betting is closed.');
    const who = String(body.who || '').trim().slice(0, 30);
    const t = String(body.t || '');
    const amt = Math.round(+body.amt * 100) / 100;
    if (!who) return fail('Put your name on the ticket first.');
    if (!PICKS[t]) return fail('Unknown bet type.');
    if (!(amt > 0) || amt > 10000) return fail('Stake has to be between $0 and $10,000.');
    if (!body.sk || String(body.sk).length < 16) return fail('Reload the page and try again.');
    const live = new Set(race.racers.filter(r => !r.scr).map(r => r.id));
    let r = null, c = null;
    if (PICKS[t] === 1) {
      r = String(body.r || '');
      if (!live.has(r)) return fail('That chugger isn\'t in the race.');
    } else {
      c = Array.isArray(body.c) ? body.c.map(String) : [];
      if (c.length !== PICKS[t] || new Set(c).size !== c.length || !c.every(x => live.has(x))) return fail(`Pick ${PICKS[t]} different chuggers.`);
    }
    const n = await db.prepare('SELECT COUNT(*) AS n FROM bets').first('n');
    if (n >= MAX_BETS) return fail('The betting window is full.');
    await db.prepare('INSERT INTO bets (id, who, t, r, c, amt, owner, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), who, t, r, c ? JSON.stringify(c) : null, amt, await ownerOf(body.sk), Date.now()).run();
    return json(await state(db));
  }

  if (path === 'cancel') {
    const race = await getRace(db);
    if (race.status !== 'open') return fail('Betting is closed, so tickets are locked.');
    const res = await db.prepare('DELETE FROM bets WHERE id = ? AND owner = ?')
      .bind(String(body.id || ''), await ownerOf(body.sk || '')).run();
    if (!res.meta.changes) return fail('Only the phone that placed a ticket can cancel it.', 403);
    return json(await state(db));
  }

  if (path === 'finish') {
    const rid = String(body.rid || '');
    if (!RID.test(rid)) return fail('Unknown chugger.');
    if (!body.sk || String(body.sk).length < 16) return fail('Reload the page and try again.');
    const race = await getRace(db);
    const r = race.racers.find(x => x.id === rid && !x.scr);
    if (!r) return fail("That chugger isn't in the race.");
    if (race.status !== 'racing') return fail("The race isn't running.");
    if (race.fin?.[rid] != null) return fail('Already recorded. Nice chug.');
    if (race.dq?.[rid]) return fail('The bookie called a glitch on this one.');
    await markFinished(db, rid);
    return json(await state(db));
  }

  if (path === 'login') {
    const bad = checkPw(env, body.pw);
    return bad ? fail(bad, 403) : json({ ok: true });
  }

  if (path === 'admin') {
    const bad = checkPw(env, body.pw);
    if (bad) return fail(bad, 403);
    if (body.op === 'patch') {
      const patch = body.data && typeof body.data === 'object' ? body.data : null;
      const keys = patch ? ['racers', 'status', 'startedAt', 'fin', 'dq', 'take'].filter(k => k in patch) : [];
      if (!keys.length) return fail('Nothing to change.');
      const cur = await getRace(db);
      if (patch.status === 'racing' && 'startedAt' in patch) patch.startedAt = Date.now();
      const merged = cleanRace({ ...cur, ...patch });
      if (!merged) return fail('Bad race data.');
      const args = keys.flatMap(k => [`$.${k}`, JSON.stringify(merged[k])]);
      const sets = keys.map((_, i) => `?${i * 2 + 1}, json(?${i * 2 + 2})`).join(', ');
      await db.prepare(`UPDATE race SET data = json_set(data, ${sets}) WHERE id = 1`).bind(...args).run();
    } else if (body.op === 'mark') {
      const rid = String(body.rid || '');
      if (!RID.test(rid)) return fail('Unknown chugger.');
      if (body.kind === 'fin') await markFinished(db, rid);
      else if (body.kind === 'dq') await db.prepare("UPDATE race SET data = json_set(data, ?1, json('true')) WHERE id = 1").bind(dqPath(rid)).run();
      else if (body.kind === 'undo') await db.prepare('UPDATE race SET data = json_remove(data, ?1, ?2) WHERE id = 1').bind(finPath(rid), dqPath(rid)).run();
      else return fail('Unknown action.');
    } else if (body.op === 'race') {
      const data = cleanRace(body.data);
      if (!data) return fail('Bad race data.');
      await db.prepare('UPDATE race SET data = ? WHERE id = 1').bind(JSON.stringify(data)).run();
    } else if (body.op === 'del') {
      await db.prepare('DELETE FROM bets WHERE id = ?').bind(String(body.id || '')).run();
    } else if (body.op === 'reset') {
      await db.prepare('DELETE FROM bets').run();
    } else return fail('Unknown action.');
    return json(await state(db));
  }

  return fail('Not found.', 404);
}
