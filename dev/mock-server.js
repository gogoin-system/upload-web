// 假後端：只用來在本機測試上傳頁面，不會上線。
// 執行：node dev/mock-server.js  然後開 http://localhost:8080
// 測試錯誤：客戶名稱填「test429」→ 上傳太頻繁；填「test507」→ 空間不足；「test400」→ 後端擋檔案類型；
//           填「testflaky」→ 每個檔案第二段會失敗一次（測續傳）。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PUBLIC = path.join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 8080);
const sessions = new Map(); // id -> { total, received, failOnce }
const batches = new Map();
let down = false; // GET /mock/down?on=1 模擬 Google 連不上

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (req.method === 'POST' && url.pathname === '/api/batches') {
    const body = JSON.parse((await readBody(req)).toString() || '{}');
    const name = String(body.customerName || '');
    if (name === 'test429') return json(res, 429, { error: 'rate_limited', message: '上傳太頻繁' });
    if (name === 'test507') return json(res, 507, { error: 'storage_full', message: '空間不足' });
    if (name === 'test400') return json(res, 400, { error: 'file_type_not_allowed', message: '有檔案類型不在允許清單內。', rejected: ['x.exe'] });
    const token = crypto.randomUUID();
    const folderName = '20261201_120000_' + name;
    const uploads = (body.files || []).map((f) => {
      const id = crypto.randomUUID();
      sessions.set(id, { total: f.size, received: 0, failOnce: name === 'testflaky' });
      return { name: f.name, size: f.size, uploadUrl: `/mock-google/${id}` };
    });
    batches.set(token, { folderName, files: body.files });
    console.log('batch', folderName, body.files.map((f) => f.name));
    return json(res, 200, { token, folderName, uploads });
  }

  if (req.method === 'POST' && url.pathname === '/api/batches/complete') {
    const body = JSON.parse((await readBody(req)).toString() || '{}');
    const b = batches.get(body.token);
    if (!b) return json(res, 400, { error: 'invalid_token', message: '上傳憑證無效或已過期。' });
    console.log('complete', b.folderName, body.token.slice(0, 8));
    return json(res, 200, { ok: true, received: b.files.map((f) => f.name), missing: [] });
  }

  if (url.pathname === '/mock/down') { down = url.searchParams.get('on') === '1'; return json(res, 200, { down }); }

  const g = /^\/mock-google\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'PUT' && g) {
    const s = sessions.get(g[1]);
    if (!s) { res.writeHead(404); return res.end(); }
    if (down) { req.socket.destroy(); return; }
    const data = await readBody(req);
    const cr = req.headers['content-range'] || '';
    const range = () => (s.received > 0 ? { Range: `bytes=0-${s.received - 1}` } : {});
    if (cr.startsWith('bytes */')) {
      if (s.received >= s.total) return json(res, 200, { id: 'drive-' + g[1] });
      res.writeHead(308, range()); return res.end();
    }
    if (s.failOnce && s.received > 0) {
      s.failOnce = false;
      req.socket.destroy(); // 模擬斷線
      return;
    }
    await new Promise((r) => setTimeout(r, 300)); // 模擬傳輸時間
    s.received += data.length;
    if (s.received >= s.total) return json(res, 200, { id: 'drive-' + g[1] });
    res.writeHead(308, range()); return res.end();
  }

  // 靜態檔案
  let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
  if (!p) p = 'index.html';
  const file = path.join(PUBLIC, p);
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end('not found');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, () => console.log(`http://localhost:${PORT}`));
