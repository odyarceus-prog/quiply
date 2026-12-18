// اختبار شامل: مباريات كاملة بعدد لاعبين مختلف + فحوص النزاهة + فحوص بنك الأسئلة والجرأة وزر Home
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const assert = require('assert');
const PORT = 3999, URL = 'http://localhost:' + PORT;
const emit = (s, ev, d) => new Promise(r => s.emit(ev, d, r));
const bank = require('./questions.json');
const qInfo = qid => { const x = bank.q[+qid.slice(1) - 1]; return { type: x[0], text: x[1], cat: x[2], bold: x[3] }; };

// ---------- فحوص ثابتة على بنك الأسئلة ----------
function checkBank() {
  const codes = Object.keys(bank.cats);
  assert.strictEqual(codes.length, 60, 'يجب أن يكون هناك 60 تصنيفًا: ' + codes.length);
  assert.strictEqual(new Set(Object.values(bank.cats)).size, 60, 'أسماء تصنيفات مكررة');
  const per = {};
  for (const x of bank.q) {
    assert(bank.cats[x[2]], 'تصنيف غير معرّف: ' + x[2]);
    assert('ocfsrp'.includes(x[0]), 'نوع غير معروف: ' + x[0]);
    assert([1, 2, 3].includes(x[3]), 'جرأة غير صحيحة');
    if (x[0] === 'f') assert(x[1].includes('______'), 'سؤال املأ الفراغ بلا فراغ: ' + x[1]);
    const p = per[x[2]] || (per[x[2]] = { types: new Set(), lv: new Set(), n: 0 });
    p.types.add(x[0]); p.lv.add(x[3]); p.n++;
  }
  for (const c of codes) {
    assert(per[c], 'تصنيف بلا أسئلة: ' + c);
    assert.strictEqual(per[c].types.size, 6, `التصنيف ${c} لا يحوي الأنواع الستة`);
    assert.strictEqual(per[c].lv.size, 3, `التصنيف ${c} لا يحوي مستويات الجرأة الثلاثة`);
  }
  assert.strictEqual(new Set(bank.q.map(x => x[1])).size, bank.q.length, 'أسئلة مكررة');
  console.log(`✓ البنك: ${codes.length} تصنيفًا، ${bank.q.length} سؤالًا، كل تصنيف يحوي الأنواع الستة ومستويات الجرأة الثلاثة`);
}

const stats = { 1: [], 2: [], 3: [] };

async function runMatch(N, { dropOne = false, leaveOne = false, bold } = {}) {
  const bots = [];
  const mk = async name => {
    const s = io(URL, { transports: name === 'لاعب1' ? ['polling'] : ['websocket'] }); // لاعب واحد عبر polling
    const b = { s, name, st: null, qids: [], seen: new Set(), selfVoteRejected: 0, answeredRound: new Set(), votedKey: new Set(), leaked: 0 };
    s.on('state', st => { b.st = st; react(b); });
    await new Promise(r => s.on('connect', r));
    bots.push(b); return b;
  };
  function react(b) {
    const st = b.st;
    if (st.phase === 'answering' && st.myQs && !b.answeredRound.has(st.round)) {
      b.answeredRound.add(st.round);
      st.myQs.forEach(q => { b.qids.push(q.qid); b.s.emit('answer', { qi: q.qi, text: `جواب ${b.name} ${q.qi}` }); });
      if (b.skip) return;
      setTimeout(() => b.s.emit('done'), 10);
    }
    if (st.phase === 'answering' && st.myQs) // لا يجوز رؤية إجابات الآخرين
      st.myQs.forEach(q => { if (q.answer && !q.answer.includes(b.name)) b.leaked++; });
    if (st.phase === 'voting' && st.cur) {
      const key = st.round + ':' + st.cur.idx;
      b.seen.add(key);
      if (!b.votedKey.has(key)) {
        b.votedKey.add(key);
        const mine = st.cur.options.find(o => o.mine);
        if (mine) b.s.emit('vote', { i: mine.i }, r => { if (r && r.error) b.selfVoteRejected++; });
        if (st.cur.canVote) setTimeout(() => {
          const o = st.cur.options.filter(o => !o.mine); // دائمًا لأول خيار لغير نفسه
          b.s.emit('vote', { i: o[0].i }, () => {});
          b.s.emit('vote', { i: o[o.length - 1].i }, r => { if (r && r.error) b.dupRejected = (b.dupRejected || 0) + 1; });
        }, 5);
      }
    }
  }
  const host = await mk('المضيف');
  const { code } = await emit(host.s, 'create', { name: 'المضيف' });
  const tvs = io(URL, { transports: ['websocket'] }); const tvSeen = new Set(); let tvBad = 0;
  await new Promise(r => tvs.on('connect', r));
  assert((await emit(tvs, 'watch', { code })).ok, 'tv watch');
  tvs.on('state', st => { tvSeen.add(st.phase); if (st.me || st.myQs) tvBad++; });
  for (let i = 1; i < N; i++) { const b = await mk('لاعب' + i); const r = await emit(b.s, 'join', { code, name: b.name }); assert(r.ok, 'join'); }
  const dup = await mk('x'); assert((await emit(dup.s, 'join', { code, name: 'لاعب1' })).error, 'duplicate name allowed'); dup.s.close(); bots.pop();
  // الإعدادات المحذوفة (تصنيفات/تنوع/كوميديا سوداء/فلسفة) يجب أن تُتجاهل ولا تظهر للاعبين
  host.s.emit('settings', { cats: ['x'], diversity: 1, dark: false, philo: false, ...(bold ? { bold } : {}) });
  await new Promise(r => setTimeout(r, 50));
  const set = host.st.settings;
  for (const k of ['cats', 'diversity', 'dark', 'philo']) assert(!(k in set), 'إعداد محذوف ما زال ظاهرًا: ' + k);
  assert.strictEqual(set.bold, bold || 2, 'مستوى الجرأة');
  const bad = await emit(host.s, 'start'); // يجب أن ينجح عند 3+
  assert(bad.ok, 'start failed');
  if (dropOne) { bots[N - 1].skip = true; setTimeout(() => bots[N - 1].s.close(), 100); }
  if (leaveOne) { bots[N - 1].skip = true; setTimeout(() => bots[N - 1].s.emit('leave'), 100); }
  const final = await new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('timeout N=' + N)), 60000);
    host.s.on('state', st => { if (st.phase === 'final') { clearTimeout(to); res(st); } });
  });
  const lost = dropOne || leaveOne;
  const active = lost ? bots.slice(0, N - 1) : bots;
  // 5 أسئلة لكل لاعب، دون تكرار داخل المباراة
  for (const b of bots) {
    if (lost && b === bots[N - 1]) continue;
    assert.strictEqual(b.qids.length, 5, `${b.name}: ${b.qids.length} questions`);
  }
  const uniq = new Set(); bots.forEach(b => b.qids.forEach(q => uniq.add(q)));
  assert.strictEqual(uniq.size, 2 * N + 1, `unique questions ${uniq.size} != ${2 * N + 1}`);
  active.forEach(b => assert.strictEqual(b.leaked, 0, 'answers leaked'));
  active.forEach(b => assert(b.selfVoteRejected > 0, 'self vote not rejected'));
  await new Promise(r => setTimeout(r, 100));
  for (const ph of ['lobby', 'answering', 'voting', 'reveal', 'roundEnd', 'final']) assert(tvSeen.has(ph), 'tv missed ' + ph);
  assert.strictEqual(tvBad, 0, 'tv got private data'); tvs.close();
  const total = final.players.reduce((a, p) => a + p.score, 0);
  // فحوص جودة الاختيار: جرأة، تصنيفات، أنواع، كوميديا سوداء وفلسفة
  const infos = [...uniq].map(qInfo), lvl = bold || 2;
  infos.forEach(x => assert(lvl === 1 ? x.bold === 1 : lvl === 2 ? x.bold <= 2 : true, `سؤال أجرأ من المستوى ${lvl}: ${x.text}`));
  assert.strictEqual(new Set(infos.map(x => x.cat)).size, infos.length, 'تصنيف تكرر داخل المباراة');
  assert(infos.some(x => x.cat === 'dk'), 'لا يوجد سؤال كوميديا سوداء'); assert(infos.some(x => x.cat === 'ph'), 'لا يوجد سؤال فلسفي');
  assert(new Set(infos.map(x => x.type)).size >= Math.min(5, infos.length - 1), 'أنواع التحديات قليلة التنوع');
  const mostOpener = Math.max(...Object.values(infos.reduce((a, x) => (a[x.text.split(' ')[0]] = (a[x.text.split(' ')[0]] || 0) + 1, a), {})));
  assert(mostOpener <= Math.ceil(infos.length * 0.5), 'صيغة افتتاح واحدة تهيمن: ' + mostOpener);
  infos.forEach(x => stats[lvl].push(x.bold));
  console.log(`✓ N=${N}${dropOne ? ' (لاعب منقطع)' : ''}${leaveOne ? ' (لاعب غادر عبر Home)' : ''} جرأة=${lvl}: أسئلة فريدة=${uniq.size}، تصنيفات=${new Set(infos.map(x => x.cat)).size}، أنواع=${new Set(infos.map(x => x.type)).size}، النقاط=${total}`);
  assert(total > 0);
  // إعادة مباراة بنفس الغرفة: لا تكرار للأسئلة السابقة
  if (!lost) {
    host.s.emit('rematch'); await new Promise(r => setTimeout(r, 200));
    active.forEach(b => { b.answeredRound.clear(); b.votedKey.clear(); b.prev = new Set(b.qids); b.qids = []; });
    await emit(host.s, 'start');
    await new Promise((res, rej) => { const to = setTimeout(() => rej(new Error('rematch timeout')), 60000);
      host.s.on('state', st => { if (st.phase === 'final' && st.matchNo === 2) { clearTimeout(to); res(); } }); });
    const prev = new Set(active.flatMap(b => [...b.prev])); const now = new Set(active.flatMap(b => b.qids));
    const overlap = [...now].filter(q => prev.has(q));
    assert.strictEqual(overlap.length, 0, 'questions repeated across matches: ' + overlap.length);
    console.log(`  ✓ إعادة المباراة: لا تكرار للأسئلة (${now.size} سؤالًا جديدًا)`);
  }
  bots.forEach(b => b.s.close());
}

// زر Home في غرفة الانتظار: مغادرة نظيفة وإمكانية إعادة الانضمام
async function lobbyLeave() {
  const mk = () => new Promise(r => { const s = io(URL, { transports: ['websocket'] }); s.on('connect', () => r(s)); });
  const h = await mk(), a = await mk(), b = await mk();
  let hs = null; h.on('state', st => { hs = st; });
  const { code } = await emit(h, 'create', { name: 'مضيف' });
  assert((await emit(a, 'join', { code, name: 'أ' })).ok); assert((await emit(b, 'join', { code, name: 'ب' })).ok);
  await new Promise(r => setTimeout(r, 50)); assert.strictEqual(hs.players.length, 3);
  let bGot = 0; b.on('state', () => bGot++);
  assert((await emit(a, 'leave')).ok, 'leave ack');
  await new Promise(r => setTimeout(r, 50)); assert.strictEqual(hs.players.length, 2, 'اللاعب لم يُزل من الغرفة');
  assert(!hs.players.some(p => p.name === 'أ'));
  assert((await emit(a, 'join', { code, name: 'أ' })).ok, 'تعذّرت إعادة الانضمام بعد Home');
  // خروج المضيف: تنتقل الإدارة لغيره
  const before = bGot; assert((await emit(h, 'leave')).ok);
  await new Promise(r => setTimeout(r, 50));
  assert(bGot > before, 'لم يصل تحديث بعد خروج المضيف');
  console.log('✓ زر Home (غرفة الانتظار): مغادرة، إعادة انضمام، ونقل المضيف');
  [h, a, b].forEach(s => s.close());
}

(async () => {
  const srv = spawn('node', ['server.js'], { env: { ...process.env, PORT, FAST: '1', DB_PATH: '/tmp/qp-test.db' }, stdio: 'inherit' });
  require('fs').rmSync('/tmp/qp-test.db', { force: true });
  await new Promise(r => setTimeout(r, 1200));
  try {
    checkBank();
    for (const p of ['/healthz', '/health', '/', '/api/meta']) { const r = await fetch(URL + p); assert.strictEqual(r.status, 200, p); }
    const meta = await (await fetch(URL + '/api/meta')).json();
    assert(!('cats' in meta), 'التصنيفات يجب ألا تُكشف للعميل');
    console.log('✓ /healthz و/health والصفحة الرئيسية تعيد 200، والتصنيفات غير مكشوفة');
    await lobbyLeave();
    await runMatch(3); await runMatch(8, { bold: 2 }); await runMatch(4, { bold: 1 }); await runMatch(7, { bold: 3 }); await runMatch(10, { bold: 3 });
    await runMatch(6, { bold: 1 }); await runMatch(5, { dropOne: true }); await runMatch(5, { leaveOne: true });
    const avg = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
    console.log(`  متوسط جرأة الأسئلة المختارة: متوسط=${avg(stats[1]).toFixed(2)} عال=${avg(stats[2]).toFixed(2)} جريء جدًا=${avg(stats[3]).toFixed(2)}`);
    assert(avg(stats[3]) > 2.2, 'مستوى «جريء جدًا» لا يغلّب الأسئلة الجريئة');
    assert(avg(stats[2]) > 1.5 && avg(stats[2]) < avg(stats[3]), 'مستوى «عال» غير متدرج');
    console.log('كل الاختبارات نجحت');
  } catch (e) { console.error('✗', e.stack || e.message); process.exitCode = 1; }
  srv.kill(); process.exit();
})();
