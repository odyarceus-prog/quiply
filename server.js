const fs = require('fs'), express = require('express'), http = require('http'), path = require('path'), crypto = require('crypto');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');

const FAST = process.env.FAST === '1';
const app = express(), srv = http.createServer(app), io = new Server(srv, { pingInterval: 20000, pingTimeout: 30000, transports: ['websocket', 'polling'] });
const PUBLIC_DIR = path.join(__dirname, 'public'), INDEX = path.join(PUBLIC_DIR, 'index.html');
if (!fs.existsSync(INDEX)) console.error('WARNING: public/index.html not found at', INDEX, '- make sure the public folder is committed to GitHub');
const sendIndex = (q, s) => s.sendFile(INDEX, err => { if (err && !s.headersSent) s.status(500).send('تعذّر العثور على public/index.html — تأكد أن مجلد public مرفوع إلى GitHub'); });
app.get('/', sendIndex);
app.use(express.static(PUBLIC_DIR));
app.get('/r/:code', sendIndex);
app.get('/healthz', (q, s) => s.status(200).send('ok'));
app.get('/health', (q, s) => s.status(200).send('ok'));

// ---------- قاعدة البيانات ----------
// Render Free: نظام الملفات مؤقت (يُمسح عند إعادة التشغيل) — وهذا مقبول. عند فشل فتح الملف نستخدم الذاكرة.
let db;
try {
  db = new Database(process.env.DB_PATH || path.join(__dirname, 'data.db'));
  db.pragma('journal_mode = WAL');
} catch (e) {
  console.warn('SQLite file unavailable, using in-memory DB:', e.message);
  db = new Database(':memory:');
}
db.exec(`
create table if not exists questions(id text primary key,type text,text text,cat text,bold int,depth int,tags text);
create table if not exists used(room text,qid text,primary key(room,qid));
create table if not exists matches(id integer primary key autoincrement,room text,ended int,result text);`);
const bank = require('./questions.json');
const up = db.prepare('insert or replace into questions values(?,?,?,?,?,?,?)');
db.transaction(() => bank.q.forEach((x, i) =>
  up.run('Q' + String(i + 1).padStart(4, '0'), x[0], x[1], bank.cats[x[2]], x[3], x[4], x[5])))();
// ملاحظة: التصنيفات تعمل داخليًا فقط (60 تصنيفًا مفعّلة دائمًا) ولا تُرسل إلى اللاعبين إطلاقًا.
const stripMarks = t => t.replace(/^[«"“\s]+/, '');
const BANK = db.prepare('select * from questions').all().map(q => ({ ...q, tags: new Set(q.tags.split(' ')), opener: stripMarks(q.text).split(/\s+/)[0] }));
const QMAP = new Map(BANK.map(q => [q.id, q]));
const CATS = [...new Set(BANK.map(q => q.cat))];
const DARK_CAT = bank.cats.dk, PHILO_CAT = bank.cats.ph; // مفعّلتان دائمًا
app.get('/api/meta', (q, s) => s.json({ total: BANK.length }));

// ---------- أدوات ----------
const rnd = () => Math.random();
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const clamp = (v, a, b, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(b, Math.max(a, Math.round(v))) : d; };
const T = { reveal: FAST ? 300 : 7000, reveal3: FAST ? 300 : 12000, roundEnd: FAST ? 300 : 9000 };
const rooms = new Map(), timers = new Map();
const DEFAULTS = () => ({ max: 10, answerTime: 60, voteTime: 25, sound: true, bold: 2, mult: [100, 200, 300] });

function save(room) {
  room.last = Date.now(); // الغرف تعيش في الذاكرة فقط
}
function cleanName(n) { return String(n || '').replace(/\s+/g, ' ').trim().slice(0, 14); }
function newCode() { let c; do { c = String(Math.floor(10000 + rnd() * 90000)); } while (rooms.has(c)); return c; }
function mkPlayer(name) { return { id: crypto.randomBytes(4).toString('hex'), token: crypto.randomUUID(), name, score: 0, connected: true, done: false }; }
const Q = x => QMAP.get(x.qid);
const pname = (room, pid) => (room.players.find(p => p.id === pid) || {}).name || '؟';

// ---------- اختيار الأسئلة ----------
// الجرأة (bold): 1 متوسط، 2 عال، 3 جريء جدًا. لكل مستوى أوزان للأسئلة (جرأة السؤال نفسه 1..3):
// متوسط: أسئلة خفيفة فقط. عال: أغلبها جريء مع بعض الخفيف. جريء جدًا: أغلبها الأشد مع بعض المتوسط.
const LEVEL_W = { 1: { 1: 1 }, 2: { 2: 1, 1: 0.35 }, 3: { 3: 1, 2: 0.45, 1: 0.1 } };
function jaccard(a, b) { let i = 0; for (const t of a) if (b.has(t)) i++; return i / (a.size + b.size - i); }
function pickQuestions(room, n) {
  const W = LEVEL_W[room.settings.bold] || LEVEL_W[2]; room.notice = null;
  const used = new Set(db.prepare('select qid from used where room=?').all(room.code).map(r => r.qid));
  let pool = BANK.filter(q => W[q.bold] && !used.has(q.id));
  if (pool.length < n) {
    db.prepare('delete from used where room=?').run(room.code);
    pool = BANK.filter(q => W[q.bold]);
    room.notice = 'نفدت الأسئلة الجديدة لهذا المستوى، فأُعيد استخدام أسئلة سابقة.';
  }
  if (pool.length < n) pool = BANK.slice();
  // أقصى تنوع دائمًا: لا يتكرر تصنيف داخل المباراة، ويُفضَّل الأقل استخدامًا في الغرفة، مع توزيع الأنواع وبدايات الجمل
  const catUse = room.catUse || (room.catUse = {});
  const out = [], mc = {}, tc = {}, oc = {};
  const take = (cands, force) => {
    let best = null, bs = -1e9;
    for (const q of cands) {
      if (out.includes(q)) continue;
      let sim = 0; for (const o of out) sim = Math.max(sim, jaccard(q.tags, o.tags));
      if (sim >= 0.5) continue;
      const w = W[q.bold] || 0.05;
      const sc = rnd() * w + rnd() * 0.15 - 2 * (mc[q.cat] || 0) - 0.35 * (catUse[q.cat] || 0) - 0.7 * (tc[q.type] || 0) - 0.6 * (oc[q.opener] || 0);
      if (sc > bs) { bs = sc; best = q; }
    }
    if (!best && !force) return null;
    if (!best) best = shuffle(pool).find(q => !out.includes(q)) || pool[out.length % pool.length];
    out.push(best); mc[best.cat] = (mc[best.cat] || 0) + 1; tc[best.type] = (tc[best.type] || 0) + 1; oc[best.opener] = (oc[best.opener] || 0) + 1;
    catUse[best.cat] = (catUse[best.cat] || 0) + 1;
    return best;
  };
  // الكوميديا السوداء والفلسفة مفعّلتان دائمًا: سؤال واحد على الأقل من كل منهما في كل مباراة
  for (const c of [DARK_CAT, PHILO_CAT]) take(pool.filter(q => q.cat === c), false);
  while (out.length < n) take(pool, true);
  const ins = db.prepare('insert or ignore into used values(?,?)');
  out.forEach(q => ins.run(room.code, q.id));
  return shuffle(out).map(q => q.id);
}

// ---------- منطق المباراة ----------
const eligible = (room, x) => room.players.filter(p => !x.assign || !x.assign.includes(p.id)).map(p => p.id);
const myQs = (room, pid) => room.qs.map((x, qi) => ({ x, qi })).filter(a => !a.x.assign || a.x.assign.includes(pid));
const connected = room => room.players.filter(p => p.connected);

function setPhase(room, phase, ms) {
  room.phase = phase; room.deadline = ms ? Date.now() + ms : null; schedule(room);
}
function schedule(room) {
  clearTimeout(timers.get(room.code)); timers.delete(room.code);
  if (room.deadline) timers.set(room.code, setTimeout(() => advanceAndBroadcast(room), Math.max(0, room.deadline - Date.now())));
}
function startMatch(room) {
  const N = room.players.length;
  room.matchNo++; room.players.forEach(p => { p.score = 0; p.done = false; });
  room.matchQids = pickQuestions(room, 2 * N + 1); room.round = 0;
  startRound(room, 1);
}
function startRound(room, r) {
  const N = room.players.length, ids = room.matchQids;
  room.round = r; room.players.forEach(p => p.done = false);
  if (r < 3) {
    const order = shuffle(room.players.map(p => p.id)), base = (r - 1) * N;
    room.qs = order.map((pid, i) => ({ qid: ids[base + i], assign: [pid, order[(i + 1) % N]], answers: {} }));
  } else room.qs = [{ qid: ids[2 * N], assign: null, answers: {} }];
  setPhase(room, 'answering', room.settings.answerTime * 1000);
}
function advance(room) {
  const s = room.settings, N = room.players.length;
  if (room.phase === 'answering') {
    room.queue = room.qs.map((x, i) => i).filter(i => Object.values(room.qs[i].answers).some(t => t));
    room.cur = -1; return nextVote(room);
  }
  if (room.phase === 'voting') return resolve(room);
  if (room.phase === 'reveal') return nextVote(room);
  if (room.phase === 'roundEnd') return startRound(room, room.round + 1);
}
function nextVote(room) {
  room.cur++;
  if (room.cur >= room.queue.length) return endRound(room);
  const x = room.qs[room.queue[room.cur]];
  const ans = Object.entries(x.answers).filter(([, t]) => t);
  x.votes = {}; x.opts = shuffle(ans).map(([pid, text]) => ({ pid, text }));
  if (x.assign && ans.length === 1) { // انسحاب الخصم: يفوز الآخر دون إسقاطه
    x.forfeit = true;
    const pts = eligible(room, x).length * room.settings.mult[room.round - 1];
    x.result = { tally: [eligible(room, x).length], pts: [pts] };
    room.players.find(p => p.id === x.opts[0].pid).score += pts;
    return setPhase(room, 'reveal', T.reveal);
  }
  setPhase(room, 'voting', room.settings.voteTime * 1000);
}
function resolve(room) {
  const x = room.qs[room.queue[room.cur]], m = room.settings.mult[room.round - 1];
  const tally = x.opts.map(() => 0);
  Object.values(x.votes).forEach(i => tally[i]++);
  const pts = tally.map(t => t * m);
  x.opts.forEach((o, i) => { room.players.find(p => p.id === o.pid).score += pts[i]; });
  x.result = { tally, pts };
  setPhase(room, 'reveal', room.round === 3 ? T.reveal3 : T.reveal);
}
function endRound(room) {
  if (room.round < 3) return setPhase(room, 'roundEnd', T.roundEnd);
  setPhase(room, 'final', 0);
  const res = room.players.map(p => ({ name: p.name, score: p.score })).sort((a, b) => b.score - a.score);
  db.prepare('insert into matches(room,ended,result) values(?,?,?)').run(room.code, Date.now(), JSON.stringify(res));
}

// ---------- العرض لكل لاعب (لا تُكشف الإجابات قبل المواجهة) ----------
function view(room, pid) {
  const v = {
    code: room.code, phase: room.phase, round: room.round, matchNo: room.matchNo, host: room.hostId, me: pid,
    settings: room.settings, notice: room.notice, deadline: room.deadline, now: Date.now(),
    players: room.players.map(p => ({ id: p.id, name: p.name, score: p.score, connected: p.connected, done: p.done }))
  };
  if (room.phase === 'answering' && pid)
    v.myQs = myQs(room, pid).map(({ x, qi }) => ({ qi, qid: x.qid, type: Q(x).type, text: Q(x).text, answer: x.answers[pid] || '' }));
  if (room.phase === 'voting' || room.phase === 'reveal') {
    const x = room.qs[room.queue[room.cur]], q = Q(x), el = eligible(room, x);
    const c = { idx: room.cur, total: room.queue.length, type: q.type, text: q.text, shared: !x.assign, elig: el.length, voted: Object.keys(x.votes).length };
    if (room.phase === 'voting') {
      c.options = x.opts.map((o, i) => ({ i, text: o.text, mine: o.pid === pid }));
      c.canVote = !!pid && el.includes(pid); c.myVote = x.votes[pid] ?? null;
    } else {
      c.forfeit = !!x.forfeit;
      c.options = x.opts.map((o, i) => ({ i, text: o.text, author: pname(room, o.pid), votes: x.result.tally[i], pts: x.result.pts[i] }));
    }
    v.cur = c;
  }
  return v;
}
function broadcast(room) {
  save(room);
  const ids = io.sockets.adapter.rooms.get(room.code); if (!ids) return;
  for (const id of ids) { const s = io.sockets.sockets.get(id); if (s) s.emit('state', view(room, s.data.pid)); }
}
function advanceAndBroadcast(room) { advance(room); broadcast(room); }

// ---------- الاتصال ----------
function ctx(socket) {
  const room = rooms.get(socket.data.code); if (!room) return {};
  return { room, p: room.players.find(p => p.id === socket.data.pid) };
}
function attach(socket, room, p) {
  socket.data = { code: room.code, pid: p ? p.id : null };
  socket.join(room.code);
  if (p) { p.connected = true; }
}
io.on('connection', socket => {
  socket.data = {};
  const reply = (cb, o) => typeof cb === 'function' && cb(o);

  socket.on('create', ({ name }, cb) => {
    name = cleanName(name); if (!name) return reply(cb, { error: 'اكتب اسمك أولًا' });
    const p = mkPlayer(name), code = newCode();
    const room = { code, hostId: p.id, players: [p], phase: 'lobby', round: 0, matchNo: 0, settings: DEFAULTS(), qs: [], queue: [], cur: 0, deadline: null, last: Date.now() };
    rooms.set(code, room); attach(socket, room, p); broadcast(room);
    reply(cb, { ok: true, code, token: p.token });
  });
  socket.on('join', ({ code, name }, cb) => {
    const room = rooms.get(String(code || '').trim()); name = cleanName(name);
    if (!room) return reply(cb, { error: 'الغرفة غير موجودة أو أُغلقت' });
    if (!name) return reply(cb, { error: 'اكتب اسمك أولًا' });
    if (room.phase !== 'lobby') return reply(cb, { error: 'المباراة بدأت بالفعل' });
    if (room.players.length >= room.settings.max) return reply(cb, { error: 'الغرفة ممتلئة' });
    if (room.players.some(p => p.name.toLowerCase() === name.toLowerCase())) return reply(cb, { error: 'الاسم مستخدم في الغرفة، اختر اسمًا آخر' });
    const p = mkPlayer(name); room.players.push(p); attach(socket, room, p); broadcast(room);
    reply(cb, { ok: true, code: room.code, token: p.token });
  });
  socket.on('resume', ({ code, token }, cb) => {
    const room = rooms.get(String(code || '')); const p = room && room.players.find(p => p.token === token);
    if (!p) return reply(cb, { error: 'تعذّرت العودة' });
    attach(socket, room, p); broadcast(room); reply(cb, { ok: true });
  });
  socket.on('watch', ({ code }, cb) => {
    const room = rooms.get(String(code || '')); if (!room) return reply(cb, { error: 'الغرفة غير موجودة' });
    attach(socket, room, null); socket.emit('state', view(room, null)); reply(cb, { ok: true });
  });
  socket.on('settings', patch => {
    const { room, p } = ctx(socket); if (!p || room.hostId !== p.id || room.phase !== 'lobby') return;
    const s = room.settings;
    if ('answerTime' in patch) s.answerTime = clamp(patch.answerTime, 30, 90, 60);
    if ('voteTime' in patch) s.voteTime = clamp(patch.voteTime, 10, 60, 25);
    if ('max' in patch) s.max = Math.max(room.players.length, clamp(patch.max, 3, 10, 10));
    if ('bold' in patch) s.bold = clamp(patch.bold, 1, 3, 2);
    if ('sound' in patch) s.sound = !!patch.sound;
    broadcast(room);
  });
  socket.on('kick', ({ pid }) => {
    const { room, p } = ctx(socket); if (!p || room.hostId !== p.id || room.phase !== 'lobby' || pid === p.id) return;
    room.players = room.players.filter(x => x.id !== pid);
    for (const id of io.sockets.adapter.rooms.get(room.code) || []) {
      const s = io.sockets.sockets.get(id); if (s && s.data.pid === pid) { s.emit('kicked'); s.leave(room.code); s.data = {}; }
    }
    broadcast(room);
  });
  socket.on('start', (_, cb) => {
    const { room, p } = ctx(socket); if (!p || room.hostId !== p.id) return;
    if (!['lobby', 'final'].includes(room.phase)) return;
    if (room.players.length < 3) return reply(cb, { error: 'يلزم 3 لاعبين على الأقل' });
    startMatch(room); broadcast(room); reply(cb, { ok: true });
  });
  socket.on('rematch', () => { // العودة إلى غرفة الانتظار مع الاحتفاظ بسجل الأسئلة
    const { room, p } = ctx(socket); if (!p || room.hostId !== p.id || room.phase !== 'final') return;
    room.players = room.players.filter(x => x.connected);
    room.players.forEach(x => { x.score = 0; x.done = false; });
    room.phase = 'lobby'; room.round = 0; room.qs = []; room.notice = null; room.deadline = null; schedule(room); broadcast(room);
  });
  socket.on('answer', ({ qi, text }) => {
    const { room, p } = ctx(socket); if (!p || room.phase !== 'answering') return;
    const x = room.qs[qi]; if (!x || (x.assign && !x.assign.includes(p.id))) return;
    x.answers[p.id] = String(text || '').trim().slice(0, 160);
  });
  socket.on('done', () => {
    const { room, p } = ctx(socket); if (!p || room.phase !== 'answering') return;
    p.done = true;
    if (connected(room).every(x => x.done)) { clearTimeout(timers.get(room.code)); advanceAndBroadcast(room); } else broadcast(room);
  });
  socket.on('vote', ({ i }, cb) => {
    const { room, p } = ctx(socket); if (!p || room.phase !== 'voting') return reply(cb, { error: 'x' });
    const x = room.qs[room.queue[room.cur]]; i = Number(i);
    if (!eligible(room, x).includes(p.id) || !x.opts[i] || x.opts[i].pid === p.id || p.id in x.votes) return reply(cb, { error: 'تصويت غير مسموح' });
    x.votes[p.id] = i;
    const left = eligible(room, x).filter(id => !(id in x.votes) && room.players.find(q => q.id === id).connected);
    if (!left.length) { clearTimeout(timers.get(room.code)); advanceAndBroadcast(room); } else broadcast(room);
    reply(cb, { ok: true });
  });
  // زر Home: مغادرة الغرفة بشكل نظيف والعودة لصفحة الدخول
  socket.on('leave', (_, cb) => {
    const { room, p } = ctx(socket);
    const code = socket.data.code;
    if (code) socket.leave(code);
    socket.data = {};
    if (room && p) {
      if (room.phase === 'lobby' || room.phase === 'final') {
        room.players = room.players.filter(x => x.id !== p.id);
      } else p.connected = false; // أثناء المباراة: يبقى اسمه ونقاطه، ويُعامل كمنقطع
      if (!room.players.length || !connected(room).length) {
        rooms.delete(room.code); clearTimeout(timers.get(room.code)); timers.delete(room.code);
        db.prepare('delete from used where room=?').run(room.code);
      } else {
        if (room.hostId === p.id) room.hostId = (connected(room)[0] || room.players[0]).id;
        if (room.phase === 'answering' && connected(room).every(x => x.done)) advanceAndBroadcast(room);
        else if (room.phase === 'voting') {
          const x = room.qs[room.queue[room.cur]];
          const left = eligible(room, x).filter(id => !(id in x.votes) && room.players.find(q => q.id === id).connected);
          if (!left.length) { clearTimeout(timers.get(room.code)); advanceAndBroadcast(room); } else broadcast(room);
        } else broadcast(room);
      }
    }
    reply(cb, { ok: true });
  });
  socket.on('disconnect', () => {
    const { room, p } = ctx(socket); if (!room || !p) return;
    const still = [...(io.sockets.adapter.rooms.get(room.code) || [])].some(id => io.sockets.sockets.get(id)?.data.pid === p.id);
    if (still) return;
    p.connected = false; broadcast(room);
    setTimeout(() => { // نقل صلاحيات المضيف إذا غاب
      if (!p.connected && room.hostId === p.id) {
        const nh = room.players.find(x => x.connected); if (nh) { room.hostId = nh.id; broadcast(room); }
      }
    }, FAST ? 200 : 20000);
    if (room.phase === 'answering' && connected(room).length && connected(room).every(x => x.done)) advanceAndBroadcast(room);
  });
});

// ---------- إغلاق الغرف المهجورة واستعادة الغرف عند إعادة التشغيل ----------
setInterval(() => {
  for (const [code, room] of rooms) if (!connected(room).length && Date.now() - room.last > 2 * 3600e3) {
    rooms.delete(code); clearTimeout(timers.get(code)); db.prepare('delete from used where room=?').run(code);
  }
}, 10 * 60e3).unref();
const PORT = process.env.PORT || 3000;
srv.listen(PORT, '0.0.0.0', () => console.log('listening on', PORT, '| questions:', BANK.length, '| categories:', CATS.length));
module.exports = { srv };
