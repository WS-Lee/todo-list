#!/usr/bin/env node
// 할 일 앱 서버 (아이맥에서 실행). Node 기본 기능만 사용.
//   node server.mjs [--port 8790] [--data 데이터폴더] [--ha 주소|off] [--ha-token 파일] [--git off]
// 데이터 폴더 (기본: 이 파일 옆 data/, 깃에는 올리지 않음)
//   todo.json       지금 데이터        backups/  날짜별 사본(계속 보관)   history/  바뀌기 직전 사본(5분에 1개, 최근 300개)
//   passcode.txt    접속 암호 (처음 실행할 때 만들어짐. 고치면 암호가 바뀜)   sessions.json  암호를 넣은 기기 목록
//   repo/           비공개 백업 저장소(todo-backup). 바뀌면 10분에 한 번까지 올림
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import crypto from 'node:crypto';
import { execFile } from 'node:child_process'; import { promisify } from 'node:util'; import { fileURLToPath } from 'node:url';
const run = promisify(execFile), ROOT = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = +arg('port', process.env.PORT || 8790), DATA = path.resolve(arg('data', path.join(ROOT, 'data')));
const HA_URL = arg('ha', 'off'), HA_TOKEN = arg('ha-token', path.join(os.homedir(), '.config/home-panel/ha_token'));
const GIT_ON = arg('git', 'on') !== 'off';
const F = n => path.join(DATA, n), DOC = F('todo.json');
const log = (...a) => console.log(new Date().toLocaleString('sv-SE'), ...a);
const pad = n => String(n).padStart(2, '0'), ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const write = (f, t) => { fs.writeFileSync(f + '.tmp', t, { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };
for (const d of [DATA, F('backups'), F('history')]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

// ---------- 데이터 ----------
const KINDS = ['items', 'events', 'memos'];
let doc = { rev: 0, at: 0, items: [], events: [], memos: [], apps: null, haDel: [] };
if (fs.existsSync(DOC)) {   // 읽을 수 없으면 덮어쓰지 않고 멈춤
  try { doc = { ...doc, ...JSON.parse(fs.readFileSync(DOC, 'utf8')) }; if (!KINDS.every(k => Array.isArray(doc[k]))) throw new Error('모양이 다름'); }
  catch (x) { log('todo.json 을 읽을 수 없어 멈춤. backups/ 의 사본을 확인하세요:', x.message); process.exit(1); }
}
let lastHist = 0;
function commit(big) {
  const now = Date.now();
  if (fs.existsSync(DOC) && (big || now - lastHist > 300000)) {
    fs.copyFileSync(DOC, F(`history/${ymd(new Date())}_${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.json`)); lastHist = now;
    const h = fs.readdirSync(F('history')).sort(); h.slice(0, Math.max(0, h.length - 300)).forEach(n => fs.unlinkSync(F('history/' + n)));
  }
  doc.rev = Math.max(doc.rev + 1, now); doc.at = now;   // 데이터 폴더를 되돌려도 번호가 겹치지 않게 시각을 씀
  const t = JSON.stringify(doc, null, 1);
  write(DOC, t);
  if (KINDS.some(k => doc[k].length)) write(F(`backups/${ymd(new Date())}.json`), t);
  gitSoon();
}
const body = e => { const { ha, ...r } = e; return JSON.stringify(r); };
// 기기에서 온 고친 것만 반영 (up: 새것·고친 것, del: 지운 번호)
function apply(ch) {
  let n = 0, dels = 0;
  for (const k of KINDS) {
    const c = ch[k] || {}, list = doc[k], by = new Map(list.map(x => [String(x.id), x]));
    for (const r of c.up || []) {
      const old = by.get(String(r.id));
      if (k === 'events') {   // 우리집 달력 연결 정보는 서버 것을 지킴
        if (old && old.ha) {
          if (r.cat === 'family') { const d = old.ha.k !== 'ginyeomil' && body(r) !== body(old); r.ha = d ? { ...old.ha, dirty: 1 } : old.ha; }
          else { forget(old); delete r.ha; }
        } else if (r.cat !== 'family') delete r.ha;
      }
      if (old) { if (JSON.stringify(old) === JSON.stringify(r)) continue; for (const p of Object.keys(old)) delete old[p]; Object.assign(old, r); }
      else { list.push(r); by.set(String(r.id), r); }
      n++;
    }
    const del = new Set((c.del || []).map(String));
    if (del.size) { doc[k] = list.filter(x => { if (!del.has(String(x.id))) return true; if (k === 'events') forget(x); n++; dels++; return false; }); }
  }
  if (Array.isArray(ch.apps) && JSON.stringify(ch.apps) !== JSON.stringify(doc.apps)) { doc.apps = ch.apps; n++; }
  if (n) { commit(dels >= 10); haSoon(1200); }
  return n;
}

// ---------- 접속 암호 ----------
const passcode = () => {
  if (!fs.existsSync(F('passcode.txt'))) { const abc = 'abcdefghjkmnpqrstuvwxyz23456789'; write(F('passcode.txt'), Array.from({ length: 8 }, () => abc[crypto.randomInt(abc.length)]).join('') + '\n'); }
  return fs.readFileSync(F('passcode.txt'), 'utf8').trim().toLowerCase();
};
const YEAR = 365 * 86400, sha = t => crypto.createHash('sha256').update(t).digest('hex');
let sess = {}; try { sess = JSON.parse(fs.readFileSync(F('sessions.json'), 'utf8')); } catch {}
const authed = q => { const m = /(?:^|;\s*)todo=([\w-]+)/.exec(q.headers.cookie || ''); const s = m && sess[sha(m[1])]; return !!s && Date.now() / 1000 - s.t < YEAR; };
const fails = new Map(); let failAll = [];
const ipOf = q => String(q.headers['x-forwarded-for'] || q.socket.remoteAddress).split(',')[0].trim();
const tooMany = ip => { const t = Date.now(); const l = (fails.get(ip) || []).filter(x => t - x < 60000); if (l.length) fails.set(ip, l); else fails.delete(ip); failAll = failAll.filter(x => t - x < 600000); return l.length >= 5 || failAll.length >= 40; };

// ---------- 깃 백업 ----------
let git = {}, gitT = 0, gitBusy = false; try { git = JSON.parse(fs.readFileSync(F('git-backup.json'), 'utf8')); } catch {}
function gitSoon() { if (GIT_ON && !gitT) gitT = setTimeout(gitRun, Math.max(20000, 600000 - (Date.now() - (git.at || 0)))); }
async function gitRun() {
  clearTimeout(gitT); gitT = 0; if (!GIT_ON || gitBusy) return; gitBusy = true;
  const env = { ...process.env, PATH: '/opt/homebrew/bin:/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0' }, R = F('repo'), g = (...a) => run('git', a, { cwd: R, env, timeout: 60000 });
  try {
    if ((await run('gh', ['api', 'repos/WS-Lee/todo-backup', '--jq', '.private'], { env, timeout: 30000 })).stdout.trim() !== 'true') throw new Error('저장소가 공개 상태라 올리지 않음');
    if (!fs.existsSync(path.join(R, '.git'))) await run('git', ['clone', '-q', 'https://github.com/WS-Lee/todo-backup.git', R], { env, timeout: 60000 });
    const { haDel, ...d } = doc; write(path.join(R, 'todo.json'), JSON.stringify(d, null, 1));
    await g('add', 'todo.json');
    const dirty = await g('diff', '--cached', '--quiet').then(() => false, () => true);
    if (dirty) await g('commit', '-q', '-m', `backup: ${ymd(new Date())} ${new Date().toTimeString().slice(0, 5)} 할 일 ${doc.items.length} · 일정 ${doc.events.length} · 메모 ${doc.memos.length}`);
    await g('push', '-q', 'origin', 'HEAD:main');
    git = { ok: true, at: Date.now(), okAt: Date.now() }; if (dirty) log('깃에 올림');
  } catch (x) { git = { ...git, ok: false, at: Date.now() }; log('깃 백업 실패:', String(x.stderr || x.message).trim().split('\n')[0]); setTimeout(gitSoon, 1000); }
  write(F('git-backup.json'), JSON.stringify(git)); gitBusy = false;
}

// ---------- 우리집 달력(홈어시스턴트) 연동: 가정 일정만 오감 ----------
// 이 앱에서 만든 가정 일정은 '일반' 달력에 올리고, 기념일은 보기만 함. 우리집 달력은 종일 일정의 끝을 '마지막 날의 다음 날'로 적음.
const HA_CALS = { ilban: 'calendar.urijib_ilban', jungyo: 'calendar.urijib_jungyo', ginyeomil: 'calendar.urijib_ginyeomil' }, HA_PAST = 30, HA_AHEAD = 400;
const FREQ = { DAILY: 1, WEEKLY: 1, MONTHLY: 1, YEARLY: 1 };
let haTok = ''; try { haTok = fs.readFileSync(HA_TOKEN, 'utf8').trim(); } catch {}
const haOn = HA_URL !== 'off' && !!haTok; let ha = { on: haOn, state: '', last: 0, me: '' }, haBusy = false, haAgain = false, haT = 0;
function haSoon(ms = 0) { if (!haOn) return; clearTimeout(haT); haT = setTimeout(haSync, ms); }
function forget(e) { if (e.ha && e.ha.uid && e.ha.k !== 'ginyeomil') doc.haDel.push({ k: e.ha.k, uid: e.ha.uid }); }
const shiftDay = (s, n) => { const x = new Date(s + 'T00:00:00'); x.setDate(x.getDate() + n); return ymd(x); };
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const tzIso = (d, t) => { const o = -new Date(`${d}T${t}:00`).getTimezoneOffset(), a = Math.abs(o); return `${d}T${t}:00${o < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`; };
const haEnd = e => { const x = new Date(`${e.end}T${e.et || e.st}:00`); if (!e.et) x.setMinutes(x.getMinutes() + 1); return tzIso(ymd(x), pad(x.getHours()) + ':' + pad(x.getMinutes())); };   // 끝 시간이 없으면 1분짜리로 올림
const haD = v => v.date || ymd(new Date(v.dateTime)), haTm = v => { if (v.date) return ''; const d = new Date(v.dateTime); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
function fromHa(k, uid, list) {
  list.sort((x, y) => haD(x.start).localeCompare(haD(y.start)));
  const f = list[0], start = haD(f.start);
  let end = f.start.date ? shiftDay(f.end.date, -1) : haD(f.end); if (end < start) end = start;
  let d; try { d = JSON.parse(f.description || ''); if (!d || typeof d !== 'object' || Array.isArray(d)) throw 0; } catch { d = { memo: f.description || '' }; }
  const note = String(d.memo || '').trim(); delete d.memo;
  const rr = f.rrule || '', m = /^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)$/.exec(rr);
  let et = haTm(f.end); if (f.start.dateTime && new Date(f.end.dateTime) - new Date(f.start.dateTime) <= 60000) et = '';
  return { text: (f.summary || '').trim(), start, end, st: haTm(f.start), et, note, rep: rr ? (m ? m[1] : 'X') : '', occ: rr && !m ? list.map(x => haD(x.start)) : undefined, ha: { k, uid, d, loc: f.location || '', rr } };
}
function toHa(e) {
  const h = e.ha || {}, d = { notify: false, by: h.d ? '' : ha.me, ...(h.d || {}), memo: e.note || '' }; if (h.d) d.ed = ha.me;
  const ev = { summary: e.text, description: JSON.stringify(d) };
  if (e.st) { ev.dtstart = tzIso(e.start, e.st); ev.dtend = haEnd(e); } else { ev.dtstart = e.start; ev.dtend = shiftDay(e.end, 1); }
  if (FREQ[e.rep]) ev.rrule = 'FREQ=' + e.rep; else if (e.rep === 'X' && h.rr) ev.rrule = h.rr;
  if (h.loc) ev.location = h.loc;
  return ev;
}
const haSig = e => (e.rep ? [e.text, 'R', e.rep, e.st || '', daysBetween(e.start, e.end)] : [e.text, e.start, e.end, e.st || '']).join('|');
async function haFetch(k, a, b) {
  const q = s => encodeURIComponent(new Date(s + 'T00:00:00').toISOString());
  const r = await fetch(`${HA_URL}/api/calendars/${HA_CALS[k]}?start=${q(a)}&end=${q(b)}`, { headers: { Authorization: 'Bearer ' + haTok }, signal: AbortSignal.timeout(20000) });
  if (r.status === 401) throw new Error('auth'); if (!r.ok) throw new Error('http ' + r.status);
  const by = new Map(); for (const x of await r.json()) if (x.uid && x.start && x.end) (by.get(x.uid) || by.set(x.uid, { k, list: [] }).get(x.uid)).list.push(x);
  return by;
}
const haSocket = () => new Promise((res, rej) => {
  const ws = new WebSocket(HA_URL.replace(/^http/, 'ws') + '/api/websocket'), P = {}; let id = 1; const t = setTimeout(() => { ws.close(); rej(new Error('net')); }, 10000);
  ws.onerror = () => { clearTimeout(t); rej(new Error('net')); }; ws.onclose = () => Object.values(P).forEach(p => p.j(new Error('net')));
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: haTok }));
    else if (d.type === 'auth_invalid') { clearTimeout(t); ws.close(); rej(new Error('auth')); }
    else if (d.type === 'auth_ok') { clearTimeout(t); res({ close: () => ws.close(), call: msg => new Promise((r, j) => { const i = id++, x = setTimeout(() => j(new Error('net')), 20000); P[i] = { r: v => { clearTimeout(x); r(v); }, j: e => { clearTimeout(x); j(e); } }; ws.send(JSON.stringify({ ...msg, id: i })); }) }); }
    else if (P[d.id]) { const p = P[d.id]; delete P[d.id]; if (d.success === false) p.j(new Error('fail')); else p.r(d.result); }
  };
});
async function haSync() {
  if (!haOn) return; if (haBusy) { haAgain = true; return; }
  haBusy = true; haAgain = false; clearTimeout(haT);
  const was = JSON.stringify([doc.events, doc.haDel]); let sock = null; const S = async () => sock || (sock = await haSocket());
  try {
    const t0 = ymd(new Date()), w0 = shiftDay(t0, -HA_PAST), w1 = shiftDay(t0, HA_AHEAD);
    if (!ha.me) { try { ha.me = ((await (await S()).call({ type: 'auth/current_user' })) || {}).name || ''; } catch (x) { if (x.message !== 'fail') throw x; } }
    while (doc.haDel.length) {   // 1) 이 앱에서 지운 일정을 저쪽에서도 지움 (이미 없으면 넘어감)
      const d = doc.haDel[0]; try { await (await S()).call({ type: 'calendar/event/delete', entity_id: HA_CALS[d.k], uid: d.uid }); } catch (x) { if (x.message !== 'fail') throw x; }
      doc.haDel = doc.haDel.filter(x => x !== d);
    }
    const R = new Map();   // 2) 저쪽 일정을 받아 옴
    for (const m of await Promise.all(Object.keys(HA_CALS).map(k => haFetch(k, w0, w1)))) m.forEach((v, u) => R.set(u, v));
    const fam = () => doc.events.filter(e => e.cat === 'family'), used = () => new Set(fam().map(e => e.ha && e.ha.uid).filter(Boolean));
    const attach = (e, map) => { const u = used(); for (const [uid, r] of map) { if (u.has(uid)) continue; const n = fromHa(r.k, uid, r.list); if (haSig(n) === haSig(e)) { e.ha = n.ha; R.set(uid, r); return true; } } return false; };
    for (const e of fam()) {   // 3) 만들거나 고친 가정 일정을 올림 (고친 것은 지우고 다시 만듦)
      const h = e.ha; if (h && (h.k === 'ginyeomil' || !h.dirty)) continue;
      if (!h && (attach(e, R) || (!e.rep && e.end < w0))) continue;
      const s = await S(), k = (h && h.k) || 'ilban', sent = { ...e }, b0 = body(e);
      if (h && h.uid) { try { await s.call({ type: 'calendar/event/delete', entity_id: HA_CALS[k], uid: h.uid }); } catch (x) { if (x.message !== 'fail') throw x; } R.delete(h.uid); }
      await s.call({ type: 'calendar/event/create', entity_id: HA_CALS[k], event: toHa(sent) });
      sent.ha = { k, d: h && h.d, loc: h && h.loc, rr: h && h.rr };
      attach(sent, await haFetch(k, shiftDay(sent.start, -1), shiftDay(sent.end, 2)));   // 방금 만든 일정의 번호를 받아 둠
      // 올리는 사이에 기기에서 또 고치거나 지웠으면 다음 차례에 이어서 처리
      if (!doc.events.includes(e) || e.cat !== 'family') { if (e.cat !== 'family') delete e.ha; forget(sent); haAgain = true; } else { e.ha = sent.ha; if (body(e) !== b0) { e.ha.dirty = 1; haAgain = true; } }
    }
    const seen = new Set(), gone = new Set(doc.haDel.map(d => d.uid));   // 4) 저쪽 내용으로 맞춤
    doc.events = doc.events.filter(e => {
      const u = e.cat === 'family' && e.ha && e.ha.uid; if (!u) return true;
      const r = R.get(u); if (r) { seen.add(u); if (!e.ha.dirty) { delete e.occ; Object.assign(e, fromHa(r.k, u, r.list)); } return true; }
      return !!e.ha.dirty || e.start > w1;
    });
    for (const [uid, r] of R) if (!seen.has(uid) && !gone.has(uid)) doc.events.push({ id: newId(), created: Date.now(), cat: 'family', ...fromHa(r.k, uid, r.list) });
    if (ha.state !== 'ok') log('우리집 달력과 맞춤'); ha.last = Date.now(); ha.state = 'ok';
  } catch (x) { const st = x.message === 'auth' ? 'auth' : 'off'; if (ha.state !== st) log('우리집 달력 연결 안 됨:', x.message); ha.state = st; }
  if (JSON.stringify([doc.events, doc.haDel]) !== was) commit();
  if (sock) sock.close(); haBusy = false; haSoon(haAgain ? 1500 : 60000);
}

// ---------- 웹 ----------
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', webmanifest: 'application/manifest+json', png: 'image/png' };
const STATIC = /^\/(index\.html|sw\.js|manifest\.webmanifest|icons\/[\w-]+\.png)?$/;   // 이 파일들만 내보냄
const valid = ch => ch && typeof ch === 'object' && KINDS.every(k => { const c = ch[k]; return !c || ((!c.up || (Array.isArray(c.up) && c.up.every(r => r && typeof r === 'object' && r.id != null && String(r.id).length < 80))) && (!c.del || Array.isArray(c.del))); });
const readBody = q => new Promise((res, rej) => { let n = 0; const b = []; q.on('data', c => { n += c.length; if (n > 8e6) { rej(new Error('big')); q.destroy(); } else b.push(c); }); q.on('end', () => { try { res(JSON.parse(Buffer.concat(b))); } catch { res(null); } }); q.on('error', rej); });
http.createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x'), H = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' };
  const json = (c, o, h = {}) => { r.writeHead(c, { ...H, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...h }); r.end(JSON.stringify(o)); };
  try {
    if (!u.pathname.startsWith('/api/')) {
      if (q.method !== 'GET' && q.method !== 'HEAD') return json(405, {});
      if (!STATIC.test(u.pathname)) return json(404, {});
      const f = u.pathname === '/' ? 'index.html' : u.pathname.slice(1); let b = fs.readFileSync(path.join(ROOT, f));
      if (f === 'index.html') b = b.toString().replace('<meta name="todo-server" content="">', '<meta name="todo-server" content="1">');
      r.writeHead(200, { ...H, 'Content-Type': TYPES[f.split('.').pop()], 'Cache-Control': f.endsWith('.png') ? 'max-age=86400' : 'no-cache' }); return r.end(q.method === 'HEAD' ? '' : b);
    }
    if (q.method === 'POST' && !/^application\/json/.test(q.headers['content-type'] || '')) return json(415, {});
    if (u.pathname === '/api/login' && q.method === 'POST') {
      const ip = ipOf(q); if (tooMany(ip)) return json(429, { error: 'wait' });
      const a = Buffer.from(sha(String(((await readBody(q)) || {}).code || '').trim().toLowerCase())), b = Buffer.from(sha(passcode()));
      if (!crypto.timingSafeEqual(a, b)) { fails.set(ip, [...(fails.get(ip) || []), Date.now()]); failAll.push(Date.now()); await new Promise(x => setTimeout(x, 600)); return json(403, { error: 'wrong' }); }
      const tok = crypto.randomBytes(32).toString('base64url'), now = Math.floor(Date.now() / 1000);
      sess = Object.fromEntries(Object.entries(sess).filter(([, v]) => now - v.t < YEAR)); sess[sha(tok)] = { t: now, ua: String(q.headers['user-agent'] || '').slice(0, 120) }; write(F('sessions.json'), JSON.stringify(sess, null, 1));
      log('새 기기 접속'); return json(200, { ok: true }, { 'Set-Cookie': `todo=${tok}; Max-Age=${YEAR}; Path=/; HttpOnly; SameSite=Lax${q.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}` });
    }
    if (!authed(q)) return json(401, { error: 'login' });
    if (u.pathname === '/api/sync' && q.method === 'POST') {
      const b = await readBody(q); if (!b || !valid(b.ch || {})) return json(400, { error: 'bad' });
      const sent = Object.keys(b.ch || {}).length; apply(b.ch || {}); if (haOn && !haBusy && Date.now() - ha.last > 15000) haSoon();
      const { haDel, ...d } = doc; return json(200, { rev: doc.rev, doc: b.rev === doc.rev && !sent ? null : d, git, ha });
    }
    if (u.pathname === '/api/backups') {
      const out = []; for (const dir of ['backups', 'history']) for (const n of fs.readdirSync(F(dir)).filter(x => x.endsWith('.json')).sort().reverse().slice(0, dir === 'backups' ? 60 : 20)) { try { const d = JSON.parse(fs.readFileSync(F(`${dir}/${n}`))); out.push({ name: `${dir}/${n}`, at: d.at, i: d.items.length, e: d.events.length, m: d.memos.length }); } catch {} }
      return json(200, { list: out });
    }
    const m = /^\/api\/backup\/(backups|history)\/([\w-]+\.json)$/.exec(u.pathname);
    if (m && fs.existsSync(F(`${m[1]}/${m[2]}`))) return json(200, JSON.parse(fs.readFileSync(F(`${m[1]}/${m[2]}`))));
    return json(404, {});
  } catch (x) { log('오류', q.method, u.pathname, x.message); if (!r.headersSent) json(500, { error: 'server' }); else r.end(); }
}).listen(PORT, '127.0.0.1', () => { passcode(); log(`할 일 서버 켜짐: http://localhost:${PORT} (데이터: ${DATA})`); haSoon(); if (git.ok === false) gitSoon(); });
