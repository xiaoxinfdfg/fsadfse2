'use strict';
/*
 * 大物实验I 智能实验报告 —— 站点服务（静态页面 + 金数据成绩自动提交中转）
 * 运行：node server.js（监听 PORT 环境变量，默认 3000，绑定 0.0.0.0）
 * 说明：金数据 Access Token 只保存在服务端（环境变量 JINSHUJU_TOKEN 或同目录 jinshuju.config.json），
 *       本文件与配置文件都不会作为静态资源对外提供。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const FORM_TOKEN = 'xRH3oQ';
const API_BASE = 'https://jinshuju.net/api/v1/forms/' + FORM_TOKEN + '/entries';

let ACCESS_TOKEN = process.env.JINSHUJU_TOKEN || '';
if (!ACCESS_TOKEN) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'jinshuju.config.json'), 'utf8'));
    ACCESS_TOKEN = String(cfg.access_token || '');
  } catch (e) { /* 未配置 Token 时服务仍可启动，但提交接口会返回未配置 */ }
}

/* ---------------- 简易限流：按 IP，每分钟最多 20 次提交 ---------------- */
const rateBuckets = new Map();
function allowRequest(ip) {
  const now = Date.now();
  const win = 60 * 1000;
  const max = 20;
  let arr = rateBuckets.get(ip) || [];
  arr = arr.filter(t => now - t < win);
  if (arr.length >= max) { rateBuckets.set(ip, arr); return false; }
  arr.push(now);
  rateBuckets.set(ip, arr);
  return true;
}
const cleanup = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets) {
    const a = v.filter(t => now - t < 60000);
    if (a.length) rateBuckets.set(k, a); else rateBuckets.delete(k);
  }
}, 5 * 60 * 1000);
cleanup.unref();

/* ---------------- 工具函数 ---------------- */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    // 允许本地 file:// 打开的报告页跨域提交成绩
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.socket.remoteAddress || 'unknown';
}

/* ---------------- 金数据 API ---------------- */
async function callJinshuju(method, serial, text) {
  const url = method === 'PATCH' && serial
    ? API_BASE + '/' + encodeURIComponent(String(serial))
    : API_BASE;
  const resp = await fetch(url, {
    method,
    headers: {
      'Authorization': 'Bearer ' + ACCESS_TOKEN,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify({ field_1: text }),
    signal: AbortSignal.timeout(15000)
  });
  const raw = await resp.text();
  let data = null;
  try { data = JSON.parse(raw); } catch (e) {}
  return { status: resp.status, data, raw };
}

function upstreamError(status, data, raw) {
  let desc = '';
  if (data && typeof data === 'object') {
    desc = data.error_description || data.error || data.message || data.msg || '';
  }
  desc = String(desc || '').slice(0, 100);
  const map = {
    400: '金数据校验失败' + (desc ? '：' + desc : ''),
    401: '金数据 Token 无效或已被撤销，请重新生成并配置',
    402: '金数据当前套餐不支持 API 提交',
    403: '金数据拒绝写入（可能数据量已达上限）',
    404: '金数据表单或记录不存在',
    429: '金数据接口调用过于频繁，请稍后再试'
  };
  return map[status] || ('金数据接口异常（HTTP ' + status + '）');
}

async function handleSubmit(req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
    return;
  }
  const ip = clientIp(req);
  if (!allowRequest(ip)) return sendJson(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' });

  if (!ACCESS_TOKEN) {
    return sendJson(res, 500, { ok: false, error: '服务端尚未配置金数据 Token' });
  }

  let payload;
  try {
    const raw = await readBody(req, 16 * 1024);
    payload = JSON.parse(raw);
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: e && e.message === 'TOO_LARGE' ? '提交内容过长' : '请求格式错误' });
  }
  if (!payload || typeof payload !== 'object') {
    return sendJson(res, 400, { ok: false, error: '请求格式错误' });
  }

  // 文本规范化：金数据字段是单行文字，手工粘贴时换行会变空格；这里保持一致（仅把换行替换为空格）
  let text = typeof payload.text === 'string' ? payload.text : '';
  text = text.replace(/[\r\n]+/g, ' ').trim();
  if (text.length < 20 || text.length > 2000) {
    return sendJson(res, 400, { ok: false, error: '成绩文本长度不合法（应在 20~2000 字之间）' });
  }
  if (text.indexOf('学号') === -1 || text.indexOf('姓名') === -1) {
    return sendJson(res, 400, { ok: false, error: '成绩文本缺少学号或姓名，已拒绝提交' });
  }

  let serial = null;
  if (payload.serial !== undefined && payload.serial !== null && payload.serial !== '') {
    const n = Number(payload.serial);
    if (!Number.isInteger(n) || n <= 0) {
      return sendJson(res, 400, { ok: false, error: '记录编号不合法' });
    }
    serial = n;
  }

  try {
    let action = 'created';
    let up = null;

    if (serial) {
      up = await callJinshuju('PATCH', serial, text);
      if (up.status === 200 || up.status === 201) {
        action = 'updated';
      } else if (up.status === 404) {
        // 金数据里的原记录已被删除：自动改为新建
        serial = null;
        up = null;
      } else {
        const msg = upstreamError(up.status, up.data, up.raw);
        console.error('[jinshuju] update failed', serial, up.status);
        return sendJson(res, 502, { ok: false, error: msg });
      }
    }
    if (!up) {
      up = await callJinshuju('POST', null, text);
      if (up.status !== 200 && up.status !== 201) {
        const msg = upstreamError(up.status, up.data, up.raw);
        console.error('[jinshuju] create failed', up.status);
        return sendJson(res, 502, { ok: false, error: msg });
      }
      action = 'created';
    }

    const entry = (up.data && up.data.entry) || {};
    const outSerial = entry.serial_number;
    if (!outSerial) {
      console.error('[jinshuju] unexpected response', up.status);
      return sendJson(res, 502, { ok: false, error: '金数据返回结果异常（未返回记录编号）' });
    }
    console.log('[jinshuju]', action, 'serial=' + outSerial);
    return sendJson(res, 200, {
      ok: true,
      action,
      serial: outSerial,
      token: entry.token || '',
      url: (up.data && up.data.url) || ('https://next.jinshuju.net/forms/' + FORM_TOKEN + '/entries?serial_number=' + outSerial)
    });
  } catch (err) {
    const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    console.error('[jinshuju] request error', isTimeout ? 'timeout' : (err && err.message));
    return sendJson(res, isTimeout ? 504 : 502, {
      ok: false,
      error: isTimeout ? '连接金数据超时，请稍后重试' : '连接金数据失败，请检查网络后重试'
    });
  }
}

/* ---------------- 静态页面：只对外提供 .html 页面 ---------------- */
function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  let rel = pathname === '/' ? '/index.html' : pathname;
  try { rel = decodeURIComponent(rel); } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Bad Request'); return;
  }
  // 白名单：仅根目录下的 .html 文件，server.js / 配置文件 / package.json 等一律 404
  if (!/^\/[A-Za-z0-9][A-Za-z0-9._-]*\.html$/.test(rel)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const file = path.join(ROOT, rel);
  if (path.dirname(file) !== ROOT) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Forbidden'); return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache'
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

/* ---------------- 路由 ---------------- */
const server = http.createServer((req, res) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch (e) {
    res.writeHead(400); res.end('Bad Request'); return;
  }
  if (pathname.indexOf('/api/') === 0 && req.method === 'OPTIONS') {
    // CORS 预检：允许 file:// 本地页面提交（带 Content-Type / X-DWFS-Client 自定义头会触发预检）
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-DWFS-Client',
      'Access-Control-Max-Age': '86400'
    });
    res.end();
    return;
  }
  if (pathname === '/api/jinshuju/submit') return handleSubmit(req, res);
  if (pathname === '/api/jinshuju/status') {
    return sendJson(res, 200, { ok: true, configured: !!ACCESS_TOKEN, form: FORM_TOKEN });
  }
  if (pathname.indexOf('/api/') === 0) return sendJson(res, 404, { ok: false, error: 'Not Found' });
  return serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log('dwlabsy server listening on ' + HOST + ':' + PORT + ' | jinshuju token configured: ' + (ACCESS_TOKEN ? 'yes' : 'no'));
});
