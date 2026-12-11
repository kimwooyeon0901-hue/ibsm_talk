// 시바우라서 익명 게시판 — 관심사 매칭 익명 채팅 + 트친 피드
// 의존성 없음: Node.js 18 이상에서 `node server.js` 로 실행
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const POSTS_FILE = path.join(DATA_DIR, 'posts.json');
const REPORTS_FILE = path.join(DATA_DIR, 'reports.log');

const INTERESTS = ['감상', '썰', 'AU', '배포전', '원작 재탕', '연성(글)', '연성(그림)', '굿즈', '최애 장면', '그냥 수다'];
const RANDOM_AFTER_MS = 20000;   // 20초 안에 못 찾으면 아무나와 연결
const MAX_POSTS = 500;
const POST_LEN = 200;
const MSG_LEN = 500;

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- 유틸 ----------
const hash = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 24);
const rid = () => crypto.randomBytes(9).toString('base64url');
const PHONE = /(01[016789]|0\d{1,2})[\s.\-]?\d{3,4}[\s.\-]?\d{4}/;
const LINK = /(https?:\/\/|www\.|open\.kakao|discord\.gg|t\.me\/|[a-z0-9\-]+\.(com|net|kr|io|me|co|org|xyz|link|ly|gg|app|site)\b)/i;
function badText(t) {
  if (PHONE.test(t)) return '전화번호는 보낼 수 없어요.';
  if (LINK.test(t)) return '링크는 보낼 수 없어요.';
  return null;
}
function cleanInterests(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter(x => INTERESTS.includes(x)))].slice(0, 3);
}
const ANIMAL = ['멜론빵', '경광등', '무전기', '순찰차', '수첩', '손전등', '캔커피', '야간근무', '기동대', '달리기'];
const nick = () => '익명의 ' + ANIMAL[Math.floor(Math.random() * ANIMAL.length)] + ' ' + (10 + Math.floor(Math.random() * 90));

// ---------- 글 저장 ----------
let posts = [];
try { posts = JSON.parse(fs.readFileSync(POSTS_FILE, 'utf8')); } catch { posts = []; }
let saveTimer = null;
function savePosts() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = POSTS_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(posts), err => { if (!err) fs.rename(tmp, POSTS_FILE, () => {}); });
  }, 300);
}

// ---------- 접속자 상태 ----------
// clients: cid -> { streams:Set<res>, state:'idle'|'waiting'|'chat', interests, waitSince, room, nick, last:{} }
const clients = new Map();
const rooms = new Map();      // roomId -> { a, b, log:[] }  (신고용 최근 메시지만 메모리에 잠깐 보관)
const requests = new Map();   // reqId -> { from, to, postId, at }
const blocks = new Set();     // `${a}|${b}` 서로 다시 매칭되지 않게

function client(cid) {
  let c = clients.get(cid);
  if (!c) { c = { streams: new Set(), state: 'idle', interests: [], room: null, nick: nick(), last: {}, seen: Date.now() }; clients.set(cid, c); }
  return c;
}
function send(cid, type, data) {
  const c = clients.get(cid); if (!c) return;
  const line = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of c.streams) res.write(line);
}
const online = () => [...clients.values()].filter(c => c.streams.size).length;
function broadcastCount() {
  const n = online();
  for (const [cid, c] of clients) if (c.streams.size) send(cid, 'count', { n });
}
function limited(c, key, ms) {
  const now = Date.now();
  if (c.last[key] && now - c.last[key] < ms) return true;
  c.last[key] = now; return false;
}
const blocked = (a, b) => blocks.has(a + '|' + b) || blocks.has(b + '|' + a);

function openRoom(a, b, shared) {
  const id = rid();
  rooms.set(id, { a, b, log: [] });
  for (const [me, other] of [[a, b], [b, a]]) {
    const c = clients.get(me);
    c.state = 'chat'; c.room = id; c.waitSince = 0;
    send(me, 'matched', { room: id, partner: clients.get(other).nick, shared });
  }
}
function closeRoom(cid, reason) {
  const c = clients.get(cid); if (!c || !c.room) return;
  const r = rooms.get(c.room); rooms.delete(c.room);
  for (const who of r ? [r.a, r.b] : [cid]) {
    const x = clients.get(who); if (!x) continue;
    x.state = 'idle'; x.room = null;
    send(who, 'ended', { reason: who === cid ? 'self' : reason });
  }
}
function partnerOf(cid) {
  const c = clients.get(cid); if (!c || !c.room) return null;
  const r = rooms.get(c.room); if (!r) return null;
  return r.a === cid ? r.b : r.a;
}

// 매칭: 1초마다 대기열을 훑어서 겹치는 관심사가 많은 쌍부터 연결
setInterval(() => {
  const now = Date.now();
  const waiting = [...clients].filter(([, c]) => c.state === 'waiting' && c.streams.size)
    .sort((x, y) => x[1].waitSince - y[1].waitSince);
  const used = new Set();
  for (const [a, ca] of waiting) {
    if (used.has(a)) continue;
    let best = null, bestScore = 0;
    for (const [b, cb] of waiting) {
      if (b === a || used.has(b) || blocked(a, b) || cb.age !== ca.age) continue;
      const shared = ca.interests.filter(x => cb.interests.includes(x));
      if (shared.length > bestScore) { best = [b, shared]; bestScore = shared.length; }
    }
    if (!best) {
      const longWait = now - ca.waitSince >= RANDOM_AFTER_MS || !ca.interests.length;
      if (longWait) {
        const any = waiting.find(([b, cb]) => b !== a && !used.has(b) && !blocked(a, b) && cb.age === ca.age &&
          (now - cb.waitSince >= RANDOM_AFTER_MS || !cb.interests.length));
        if (any) best = [any[0], []];
      }
    }
    if (best) { used.add(a); used.add(best[0]); openRoom(a, best[0], best[1]); }
  }
}, 1000);

// 오래 끊긴 접속 정리
setInterval(() => {
  const now = Date.now();
  for (const [cid, c] of clients) {
    if (!c.streams.size && now - c.seen > 60000) { if (c.room) closeRoom(cid, 'gone'); clients.delete(cid); }
  }
  for (const [id, r] of requests) if (now - r.at > 60000) requests.delete(id);
}, 15000);
setInterval(broadcastCount, 10000);

// ---------- HTTP ----------
function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise(resolve => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > 8000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
  });
}
const validAge = a => a === 'adult' || a === 'minor';
const validCid = cid => typeof cid === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(cid);
function publicPost(p, cid) {
  return { id: p.id, text: p.text, handle: p.handle, interests: p.interests, at: p.at,
    nick: p.nick, mine: cid ? p.owner === hash(cid) : false,
    online: [...clients].some(([k, c]) => hash(k) === p.owner && c.streams.size && c.state === 'idle') };
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  // 실시간 이벤트 (Server-Sent Events)
  if (p === '/events') {
    const cid = url.searchParams.get('cid');
    if (!validCid(cid)) return json(res, 400, { error: 'bad cid' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    const c = client(cid); c.streams.add(res); c.seen = Date.now();
    const qa = url.searchParams.get('age'); if (validAge(qa) && c.state !== 'chat') c.age = qa;
    send(cid, 'hello', { nick: c.nick, state: c.state, interests: INTERESTS, n: online() });
    if (c.state === 'chat' && c.room) send(cid, 'matched', { room: c.room, partner: clients.get(partnerOf(cid))?.nick || '상대', shared: [], resumed: true });
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ping); c.streams.delete(res); c.seen = Date.now(); });
    return;
  }

  if (p === '/api/posts' && req.method === 'GET') {
    const cid = url.searchParams.get('cid');
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const mine = url.searchParams.get('mine') === '1';
    const tag = url.searchParams.get('tag') || '';
    const age = url.searchParams.get('age');
    if (!validAge(age)) return json(res, 200, { posts: [] });
    const h = validCid(cid) ? hash(cid) : null;
    const list = posts.filter(x => x.age === age && (!q || (x.text + ' ' + x.handle).toLowerCase().includes(q)) &&
      (!mine || x.owner === h) && (!tag || x.interests.includes(tag))).slice(0, 100);
    return json(res, 200, { posts: list.map(x => publicPost(x, cid)) });
  }

  if (req.method !== 'POST' && req.method !== 'DELETE') return serveStatic(req, res);
  const body = await readBody(req);
  const cid = body.cid;
  if (!validCid(cid)) return json(res, 400, { error: '잘못된 요청이에요.' });
  const c = client(cid); c.seen = Date.now();
  if (validAge(body.age) && c.state !== 'chat') c.age = body.age;
  const needAge = ['/api/match', '/api/request'].includes(p) || (p === '/api/posts' && req.method === 'POST');
  if (needAge && !validAge(c.age)) return json(res, 400, { error: '먼저 연령대를 골라 주세요.' });

  switch (p) {
    case '/api/posts': {
      if (req.method === 'DELETE') {
        const i = posts.findIndex(x => x.id === body.id && x.owner === hash(cid));
        if (i < 0) return json(res, 404, { error: '지울 수 없는 글이에요.' });
        posts.splice(i, 1); savePosts(); return json(res, 200, { ok: true });
      }
      const text = String(body.text || '').trim().slice(0, POST_LEN);
      const handle = String(body.handle || '').trim().replace(/^@/, '');
      const interests = cleanInterests(body.interests);
      if (!text) return json(res, 400, { error: '내용을 적어 주세요.' });
      if (!interests.length) return json(res, 400, { error: '관심사를 1개 이상 골라 주세요.' });
      if (handle && !/^[A-Za-z0-9_]{1,15}$/.test(handle)) return json(res, 400, { error: '트위터 아이디는 영문·숫자·_ 15자까지예요.' });
      const bad = badText(text); if (bad) return json(res, 400, { error: bad });
      if (limited(c, 'post', 60000)) return json(res, 429, { error: '글은 1분에 하나씩 올릴 수 있어요.' });
      const post = { id: rid(), text, handle, interests, age: c.age, at: Date.now(), nick: c.nick, owner: hash(cid) };
      posts.unshift(post); if (posts.length > MAX_POSTS) posts.length = MAX_POSTS;
      savePosts(); return json(res, 200, { post: publicPost(post, cid) });
    }
    case '/api/match': {
      if (c.state === 'chat') return json(res, 409, { error: '이미 대화 중이에요.' });
      c.interests = cleanInterests(body.interests); c.state = 'waiting'; c.waitSince = Date.now();
      return json(res, 200, { ok: true });
    }
    case '/api/cancel': {
      if (c.state === 'waiting') c.state = 'idle';
      return json(res, 200, { ok: true });
    }
    case '/api/leave': { closeRoom(cid, 'left'); return json(res, 200, { ok: true }); }
    case '/api/msg': {
      const other = partnerOf(cid);
      if (!other) return json(res, 409, { error: '대화가 끝났어요.' });
      const text = String(body.text || '').trim().slice(0, MSG_LEN);
      if (!text) return json(res, 400, { error: '' });
      const bad = badText(text); if (bad) return json(res, 400, { error: bad });
      if (limited(c, 'msg', 300)) return json(res, 429, { error: '조금 천천히 보내 주세요.' });
      const r = rooms.get(c.room);
      r.log.push({ from: hash(cid), text, at: Date.now() }); if (r.log.length > 30) r.log.shift();
      send(other, 'msg', { text, at: Date.now() });
      return json(res, 200, { ok: true });
    }
    case '/api/typing': {
      const other = partnerOf(cid); if (other && !limited(c, 'typing', 1500)) send(other, 'typing', {});
      return json(res, 200, { ok: true });
    }
    case '/api/report': {
      const other = partnerOf(cid);
      const r = c.room && rooms.get(c.room);
      if (!other || !r) return json(res, 409, { error: '신고할 대화가 없어요.' });
      const entry = { at: new Date().toISOString(), reporter: hash(cid), reported: hash(other),
        reason: String(body.reason || '').slice(0, 200), recent: r.log.filter(m => m.from === hash(other)).slice(-10) };
      fs.appendFile(REPORTS_FILE, JSON.stringify(entry) + '\n', () => {});
      blocks.add(cid + '|' + other);
      closeRoom(cid, 'left');
      return json(res, 200, { ok: true });
    }
    case '/api/request': {
      if (c.state !== 'idle') return json(res, 409, { error: '대화 중이거나 매칭 중에는 신청할 수 없어요.' });
      const post = posts.find(x => x.id === body.postId);
      if (!post) return json(res, 404, { error: '글이 사라졌어요.' });
      if (post.owner === hash(cid)) return json(res, 400, { error: '내 글이에요.' });
      if (post.age !== c.age) return json(res, 403, { error: '같은 연령대끼리만 대화할 수 있어요.' });
      const target = [...clients].find(([k, x]) => hash(k) === post.owner && x.streams.size);
      if (!target || target[1].state !== 'idle' || target[1].age !== c.age) return json(res, 409, { error: '글쓴이가 지금 접속해 있지 않거나 대화 중이에요.' });
      if (blocked(cid, target[0])) return json(res, 409, { error: '신청할 수 없는 상대예요.' });
      if (limited(c, 'request', 5000)) return json(res, 429, { error: '잠시 후 다시 신청해 주세요.' });
      const id = rid();
      requests.set(id, { from: cid, to: target[0], postId: post.id, at: Date.now() });
      send(target[0], 'request', { id, nick: c.nick, post: post.text.slice(0, 60) });
      return json(res, 200, { ok: true });
    }
    case '/api/accept':
    case '/api/decline': {
      const r = requests.get(body.id);
      if (!r || r.to !== cid) return json(res, 404, { error: '만료된 신청이에요.' });
      requests.delete(body.id);
      if (p === '/api/decline') { send(r.from, 'declined', {}); return json(res, 200, { ok: true }); }
      const from = clients.get(r.from);
      if (!from || !from.streams.size || from.state !== 'idle' || c.state === 'chat' || from.age !== c.age) return json(res, 409, { error: '신청한 사람이 자리를 비웠어요.' });
      if (c.state === 'waiting') c.state = 'idle';
      openRoom(r.from, cid, []);
      return json(res, 200, { ok: true });
    }
  }
  json(res, 404, { error: 'not found' });
});

server.listen(PORT, () => console.log(`시바우라서 익명 게시판: http://localhost:${PORT}`));
