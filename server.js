// 이편한세상녹양역부동산 홈페이지 서버 (외부 패키지 없음)
// 필요한 설정: ADMIN_PASSWORD(관리자 비밀번호), 저장 공간(Volume) 연결
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.ADMIN_PASSWORD || '';
const PW_OK = PASSWORD.length >= 8;
const DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR || '';
const TYPES = ['매매', '전세', '월세', '상가', '토지', '기타'];
const LINKS = ['naver', 'kakao', 'blog', 'youtube', 'insta'];
const MAX = 30, PMAX = 3, BODY = 8 * 1024 * 1024, DAYS = 30;

const template = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const office = fs.readFileSync(path.join(__dirname, 'office.jpg'));
const DATA_RE = /(<script type="application\/json" id="site-data">)([\s\S]*?)(<\/script>)/;
let site = { rev: 0, data: JSON.parse(template.match(DATA_RE)[2]) };
let inquiries = [];

/* ---------- 저장 ---------- */
let storage = false;
const file = n => path.join(DIR, n);
function load(name, fallback) {
  if (!fs.existsSync(file(name))) return fallback;
  return JSON.parse(fs.readFileSync(file(name), 'utf8'));
}
function write(name, value) { // 도중에 꺼져도 기존 파일이 깨지지 않도록 임시 파일에 쓴 뒤 교체
  const tmp = file(name + '.tmp'), fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, typeof value === 'object' && !Buffer.isBuffer(value) ? JSON.stringify(value) : value); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file(name));
}
if (DIR) {
  try {
    fs.mkdirSync(file('photos'), { recursive: true });
    site = load('site.json', site);
    inquiries = load('inquiries.json', []);
    write('check.txt', 'ok');
    storage = true;
  } catch (e) { console.error('저장 공간을 읽을 수 없어 저장 기능을 끕니다:', e.message); }
}

/* ---------- 로그인 ---------- */
const sha = s => crypto.createHash('sha256').update(s).digest();
const KEY = PW_OK ? crypto.scryptSync(PASSWORD, 'nokyang-session-v1', 32) : null;
const sign = exp => crypto.createHmac('sha256', KEY).update(String(exp)).digest('hex');
function isOwner(req) {
  if (!KEY) return false;
  const m = /(?:^|;\s*)adm=(\d{1,16})\.([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || '');
  return !!m && +m[1] > Date.now() && crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(sign(m[1])));
}
const tries = new Map();
const ipOf = req => String(req.headers['x-real-ip'] || req.socket.remoteAddress);
function blocked(ip) { const t = tries.get(ip); return !!t && t.n >= 8 && Date.now() - t.at < 15 * 60e3; }
function failed(ip) {
  const t = tries.get(ip), now = Date.now();
  if (tries.size > 5000) for (const [k, v] of tries) if (now - v.at > 15 * 60e3) tries.delete(k);
  tries.set(ip, { n: t && now - t.at < 15 * 60e3 ? t.n + 1 : 1, at: now });
}
// 다른 사이트에서 몰래 보낸 요청 거절
function sameOrigin(req) {
  const o = req.headers.origin;
  try { return !!o && [req.headers.host, req.headers['x-forwarded-host']].includes(new URL(o).host); } catch { return false; }
}

/* ---------- 입력 검사 ---------- */
class Bad extends Error { constructor(code, status = 400) { super(code); this.code_ = code; this.status = status; } }
const text = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : '';
const httpUrl = v => { v = text(v, 500); return /^https?:\/\//i.test(v) ? v : ''; };
function photo(v, fresh) {
  if (typeof v !== 'string') throw new Bad('bad_photo');
  const old = /^\/photos\/([0-9a-f]{40}\.jpg)$/.exec(v);
  if (old) { if (!fs.existsSync(file('photos/' + old[1]))) throw new Bad('bad_photo'); return v; }
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(v);
  const buf = m && Buffer.from(m[1], 'base64');
  if (!buf || buf.length < 100 || buf.length > 1.5e6 || buf.readUIntBE(0, 3) !== 0xffd8ff) throw new Bad('bad_photo');
  const name = sha(buf).toString('hex').slice(0, 40) + '.jpg';
  fresh.set(name, buf);
  return '/photos/' + name;
}
function clean(d, fresh) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.listings)) throw new Bad('bad_data');
  if (d.listings.length > MAX) throw new Bad('too_many');
  const links = {}; for (const k of LINKS) links[k] = httpUrl(d.links && d.links[k]);
  const ids = new Set();
  const listings = d.listings.map(x => {
    const id = x && text(x.id, 40), title = x && text(x.title, 200);
    if (!id || !/^[\w-]+$/.test(id) || ids.has(id) || !title || !TYPES.includes(x.type)) throw new Bad('bad_data');
    ids.add(id);
    const ps = Array.isArray(x.photos) ? x.photos : [];
    if (ps.length > PMAX) throw new Bad('bad_photo');
    return { id, type: x.type, title, price: text(x.price, 100), area: text(x.area, 200), desc: text(x.desc, 5000), photos: ps.map(p => photo(p, fresh)) };
  });
  return { notice: text(d.notice, 500), links, listings };
}
function saveSite(body) {
  if (body.rev !== site.rev) throw new Bad('conflict', 409);
  const fresh = new Map(), data = clean(body.data, fresh), next = { rev: site.rev + 1, data };
  for (const [n, b] of fresh) if (!fs.existsSync(file('photos/' + n))) write('photos/' + n, b);
  if (site.rev) write('site.backup.json', site);
  write('site.json', next);
  site = next;
  // 어느 매물에도 쓰이지 않는 사진 정리
  const used = new Set(data.listings.flatMap(l => l.photos.map(p => p.slice(8))));
  try { for (const n of fs.readdirSync(file('photos'))) if (!used.has(n)) fs.unlinkSync(file('photos/' + n)); } catch (e) { console.error(e.message); }
  return site;
}
const VIA = ['전화', '카카오톡', '방문', '온라인'], STATUS = ['신규', '상담중', '완료'];
function saveInquiry(b) {
  let next;
  if (b.op === 'add') {
    if (inquiries.length >= 1000) throw new Bad('too_many');
    const d = b.data || {}, q = { id: crypto.randomUUID(), name: text(d.name, 50), phone: text(d.phone, 40), via: VIA.includes(d.via) ? d.via : '전화', msg: text(d.msg, 3000), status: '신규', at: new Date().toISOString() };
    if (!q.name && !q.msg) throw new Bad('bad_data');
    next = [q, ...inquiries];
  } else if (b.op === 'status' && STATUS.includes(b.status)) next = inquiries.map(q => q.id === b.id ? { ...q, status: b.status } : q);
  else if (b.op === 'delete') next = inquiries.filter(q => q.id !== b.id);
  else throw new Bad('bad_data');
  write('inquiries.json', next);
  return inquiries = next;
}

/* ---------- 화면 ---------- */
const safeJson = v => JSON.stringify(v).replace(/</g, '\\u003c');
function page(owner) {
  const mode = '<script type="application/json" id="site-mode">' + safeJson(owner ? { owner: true, rev: site.rev, storage } : { owner: false }) + '</script>\n';
  return template.replace(DATA_RE, (_, a, __, c) => mode + a + safeJson(site.data) + c);
}
function loginPage(msg) {
  const form = PW_OK
    ? '<form method="post" action="/admin/login"><input type="text" name="username" value="admin" autocomplete="username" hidden><label for="pw">비밀번호</label><input id="pw" name="password" type="password" autocomplete="current-password" required autofocus><label class="sh"><input type="checkbox" onclick="pw.type=this.checked?\'text\':\'password\'"> 비밀번호 보기</label><button>들어가기</button></form>'
    : '<p>아직 관리자 비밀번호가 정해지지 않았습니다.<br>Railway의 Variables 화면에서 <b>ADMIN_PASSWORD</b>를 8자 이상으로 넣어 주세요.</p>';
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>관리자 로그인</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fbf6ec;color:#1c2623;font:17px/1.6 "Malgun Gothic","Apple SD Gothic Neo",system-ui,sans-serif;padding:16px;word-break:keep-all}
main{width:100%;max-width:400px;background:#fff;border:1px solid #dde2df;border-radius:10px;padding:28px 24px}h1{font-size:1.35rem;margin:0 0 16px;color:#046a38}label{display:block;font-weight:700;margin-bottom:6px}
input[type=password],input[type=text]{width:100%;font:inherit;padding:13px;border:1px solid #9aa6a0;border-radius:6px}[hidden]{display:none!important}.sh{font-weight:400;margin:10px 0 18px}.sh input{width:18px;height:18px;vertical-align:-3px}
button{width:100%;font:inherit;font-weight:700;padding:14px;border:0;border-radius:6px;background:#e34222;color:#fff;cursor:pointer}.m{background:#fdeae5;color:#8f210c;font-weight:700;padding:10px 14px;border-radius:6px}a{color:#046a38;display:inline-block;margin-top:18px}:focus-visible{outline:3px solid #046a38;outline-offset:2px}</style></head>
<body><main><h1>관리자 로그인</h1>${msg ? `<p class="m" role="alert">${msg}</p>` : ''}${form}<a href="/">홈페이지로 돌아가기</a></main></body></html>`;
}

/* ---------- 요청 처리 ---------- */
const HEAD = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
function send(res, status, type, body, extra) {
  res.writeHead(status, { ...HEAD, 'Content-Type': type, 'Cache-Control': 'private, no-store', ...extra });
  res.end(body);
}
const html = (res, status, body, extra) => send(res, status, 'text/html; charset=utf-8', body, extra);
const json = (res, status, body) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(body));
const go = (res, to, extra) => send(res, 303, 'text/plain; charset=utf-8', '', { Location: to, ...extra });
const cookie = (v, age) => ({ 'Set-Cookie': `adm=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}` });
function read(req, limit) {
  return new Promise((ok, no) => {
    const parts = []; let n = 0;
    req.on('data', c => { n += c.length; if (n <= limit) parts.push(c); });
    req.on('end', () => n > limit ? no(new Bad('too_large', 413)) : ok(Buffer.concat(parts).toString('utf8')));
    req.on('error', no);
  });
}
async function handle(req, res) {
  const p = req.url.split('?')[0], get = req.method === 'GET' || req.method === 'HEAD';
  if (get) {
    if (p === '/healthz') return send(res, 200, 'text/plain', 'ok');
    if (p === '/' || p === '/index.html') return html(res, 200, page(isOwner(req)));
    if (p === '/admin') return isOwner(req) ? html(res, 200, page(true)) : html(res, 200, loginPage(''));
    if (p === '/admin/') return go(res, '/admin');
    if (p === '/office.jpg') return send(res, 200, 'image/jpeg', office, { 'Cache-Control': 'public, max-age=86400' });
    if (p === '/robots.txt') return send(res, 200, 'text/plain', 'User-agent: *\nDisallow: /admin\n');
    const m = /^\/photos\/([0-9a-f]{40}\.jpg)$/.exec(p);
    if (m && storage && fs.existsSync(file('photos/' + m[1]))) return send(res, 200, 'image/jpeg', fs.readFileSync(file('photos/' + m[1])), { 'Cache-Control': 'public, max-age=604800, immutable' });
    if (p === '/api/inquiries') return isOwner(req) ? json(res, 200, inquiries) : json(res, 401, { code: 'login' });
  } else if (req.method === 'POST') {
    if (!sameOrigin(req)) return json(res, 403, { code: 'origin' });
    if (p === '/admin/login') {
      const ip = ipOf(req);
      if (!PW_OK) return html(res, 503, loginPage(''));
      if (blocked(ip)) return html(res, 429, loginPage('여러 번 틀려서 잠시 막아 두었습니다. 15분 뒤에 다시 해 주세요.'));
      const pw = new URLSearchParams(await read(req, 4096)).get('password') || '';
      if (!crypto.timingSafeEqual(sha(pw), sha(PASSWORD))) {
        failed(ip);
        return html(res, 401, loginPage('비밀번호가 맞지 않습니다. 다시 입력해 주세요.'));
      }
      tries.delete(ip);
      const exp = Date.now() + DAYS * 864e5;
      return go(res, '/admin', cookie(exp + '.' + sign(exp), DAYS * 86400));
    }
    if (p === '/admin/logout') return go(res, '/', cookie('', 0));
    if (p === '/api/site' || p === '/api/inquiries') {
      if (!isOwner(req)) return json(res, 401, { code: 'login' });
      if (!storage) return json(res, 503, { code: 'no_storage' });
      let body; const raw = await read(req, BODY);
      try { body = JSON.parse(raw); } catch { throw new Bad('bad_data'); }
      if (!body || typeof body !== 'object') throw new Bad('bad_data');
      return json(res, 200, p === '/api/site' ? saveSite(body) : saveInquiry(body));
    }
  }
  html(res, 404, '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>페이지 없음</title><p>찾으시는 페이지가 없습니다.</p><p><a href="/">홈페이지로 가기</a></p>');
}
const server = http.createServer((req, res) => handle(req, res).catch(e => {
  if (res.headersSent) return res.destroy();
  if (e instanceof Bad) return json(res, e.status, { code: e.code_ });
  console.error(e);
  json(res, 500, { code: e.code === 'ENOSPC' ? 'full' : 'error' });
}));
server.listen(PORT, () => console.log(`시작: ${PORT}, 저장 공간 ${storage ? '연결됨' : '없음'}, 비밀번호 ${PW_OK ? '설정됨' : '없음'}`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
