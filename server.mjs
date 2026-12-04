#!/usr/bin/env node
// 「用量分析」本机服务 — 零依赖，Node 22+ / Bun 均可运行。
//
// 它替插件页（被 magpie 沙箱，connect-src 'none'）去问 AI 服务台 codeplan 的
// console API，并把 token 只留在本机。页面的请求要带本次启动生成的随机 key
// （服务端注入 HTML，别的本机页面读不到）。
//
// 环境变量（都可选）：
//   CODEPLAN_BASE        默认 https://ai-kas.kso.net/codeplan/api
//   CODEPLAN_CONFIG      配置文件路径，默认 <magpie 配置目录>/codeplan-usage.json
//   CODEPLAN_PORT        监听端口，默认 3468
//   CODEPLAN_TOKEN       首次启动前就带上 token（写配置文件更推荐）
//   CODEPLAN_COOKIE      需要时附带 Cookie 头（整段复制）
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual, createHmac } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, statSync, appendFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(ROOT, 'ui');
const DEFAULT_BASE = 'https://ai-kas.kso.net/codeplan/api';
const DEFAULT_PORT = 3468;

// magpie 的配置目录：插件宿主以 settings.Dir() 为 cwd 启动（internal/plugin/host.go），
// 便携安装只能靠 cwd 识别；否则 XDG → ~/.config/magpie。
function magpieConfigDir() {
  try {
    const cwd = process.cwd();
    const known = ['providers.json', 'plugins.json', 'usage.jsonl'].some((f) => existsSync(path.join(cwd, f)));
    if (cwd !== ROOT && known) return cwd;
  } catch {}
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'magpie');
  return path.join(os.homedir(), '.config', 'magpie');
}
const CONFIG_DIR = magpieConfigDir();
const CONFIG_FILE = process.env.CODEPLAN_CONFIG || path.join(CONFIG_DIR, 'codeplan-usage.json');

// 极简请求日志（不含 token）：排查「页面请求到底有没有到、key 对不对、origin 是什么」。
const LOG_FILE = path.join(path.dirname(CONFIG_FILE), 'codeplan-usage.log');
function logReq(line) {
  try {
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > 256 * 1024) {
      writeFileSync(LOG_FILE, readFileSync(LOG_FILE, 'utf8').split('\n').slice(-120).join('\n') + '\n');
    }
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};

function loadConfig() {
  let cfg = {};
  try {
    if (existsSync(CONFIG_FILE)) cfg = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    console.error('[codeplan-usage] config unreadable:', e?.message || e);
  }
  return cfg;
}

function saveConfig(cfg) {
  const out = {
    base: cfg.base || DEFAULT_BASE,
    token: cfg.token || '',
    cookie: cfg.cookie || '',
    updated: new Date().toISOString(),
  };
  writeFileSync(CONFIG_FILE, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  return out;
}

// 本机日期（用户在中国，服务端的 start_date/end_date 也按本地日算）
function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function rangeOf(days) {
  const end = new Date();
  const start = new Date(end.getTime() - (Math.max(1, Math.min(90, Number(days) || 7)) - 1) * 86400000);
  return { startDate: localDate(start), endDate: localDate(end) };
}

// 「本月」从本机自然月 1 日 00:00 到今天；其他所有统计模块共用此口径。
function currentMonthRange() {
  const end = new Date();
  const start = new Date(end.getFullYear(), end.getMonth(), 1);
  return { startDate: localDate(start), endDate: localDate(end) };
}

// 问一个 console 接口。返回 {ok, status, data, error}，不抛。
async function ask(base, auth, ep, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const url = `${base.replace(/\/+$/, '')}/${ep}${qs.toString() ? '?' + qs : ''}`;
  const headers = { Accept: 'application/json' };
  if (auth.token) headers['x-console-token'] = auth.token;
  if (auth.cookie) headers['Cookie'] = auth.cookie;
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { return { ok: false, status: r.status, error: `不是 JSON（${r.status}）：${text.slice(0, 160)}` }; }
    if (!r.ok) {
      const msg = data?.message || data?.msg || data?.error || `HTTP ${r.status}`;
      return { ok: false, status: r.status, error: msg };
    }
    if (typeof data?.code === 'number' && data.code !== 0 && data.code !== 200 && !data?.data) {
      return { ok: false, status: r.status, error: data?.message || `code ${data.code}` };
    }
    return { ok: true, status: r.status, data };
  } catch (e) {
    return { ok: false, status: 0, error: String((e && e.message) || e) };
  }
}

function unauthorized(section) {
  const msg = String(section?.error || '');
  if (/未登录|登录已过期|100401/.test(msg) || section?.status === 403) {
    return '登录态失效：请在浏览器重新登录 codeplan，再更新 console token。';
  }
  return msg;
}

function overviewQueries(range) {
  const { startDate, endDate } = range;
  const base = { start_date: startDate, end_date: endDate };
  // monthly-quota 不是任意日期区间接口：一旦区间跨月，它会按 start_date 选择上个月，
  // 导致 12 月看板误显示 11 月已用额度。额度卡永远请求「今天所在月份」的单日范围，
  // 接口据此返回本月累计值。
  const monthNow = { start_date: endDate, end_date: endDate };
  return {
    summary: ['console/overview/summary', { ...base }],
    trendTokens: ['console/overview/trend', { ...base, metric: 'token' }],
    trendCost: ['console/overview/trend', { ...base, metric: 'cost' }],
    composition: ['console/overview/token-composition', { ...base }],
    // usage 的 detail 视图只认 sort_by=total/cost；返回按天的明细行，按模型/用户聚合在前端做。
    usageModels: ['console/overview/usage', { ...base, metric: 'token', group_by: 'model', page: 1, page_size: 200, sort_by: 'total', sort_order: 'desc' }],
    usageUsers: ['console/overview/usage', { ...base, metric: 'token', group_by: 'user', page: 1, page_size: 200, sort_by: 'total', sort_order: 'desc' }],
    // model-groups 必须带 scope_type；个人视角用 personal（global/team 需要更高权限或部门 id）
    modelGroups: ['console/overview/model-groups', { ...base, scope_type: 'personal' }],
    versions: ['console/overview/version-distribution', { ...base }],
    monthlyQuota: ['console/overview/monthly-quota', monthNow],
    retention: ['console/overview/retention', { ...base }],
    clients: ['console/overview/coding-plan-clients', {}],
  };
}

const RAW_PATHS = [
  'summary', 'trend', 'token-composition', 'usage', 'model-groups',
  'version-distribution', 'monthly-quota', 'retention', 'coding-plan-clients',
  'call-distribution', 'tool-insights', 'cost-top10', 'dept-top10', 'token-records',
];

export async function startServer({ port, options } = {}) {
  // 端口：manifest option → 环境变量 → 默认
  const optPort = Number(options?.port);
  const envPort = Number(process.env.CODEPLAN_PORT);
  const listenPort = Number.isInteger(optPort) && optPort > 0 ? optPort
    : Number.isInteger(envPort) && envPort > 0 ? envPort : DEFAULT_PORT;

  let cfg = loadConfig();
  const envToken = String(process.env.CODEPLAN_TOKEN || '').trim();
  const optToken = String(options?.token || '').trim();
  const optCookie = String(options?.cookie || '').trim();
  if (!cfg.token && envToken) cfg.token = envToken;
  if (!cfg.token && optToken) cfg.token = optToken;
  if (!cfg.cookie && optCookie) cfg.cookie = optCookie;
  const baseOf = () => String(cfg.base || options?.base || process.env.CODEPLAN_BASE || DEFAULT_BASE).trim();

  // page key 由本机保存的 secret 派生：服务重启（宿主重载插件、更新版本）后不变，
  // 已经打开着的页面不会突然变成 "not this page"。secret 只在配置目录（0600）。
  const pageKey = (() => {
    try {
      const p = path.join(CONFIG_DIR, 'codeplan-usage.secret');
      let secret = '';
      try { secret = readFileSync(p, 'utf8').trim(); } catch {}
      if (secret.length < 32) {
        secret = randomBytes(32).toString('hex');
        writeFileSync(p, secret + '\n', { mode: 0o600 });
      }
      return createHmac('sha256', secret).update('codeplan-usage/page/v1').digest('hex');
    } catch (e) {
      console.error('[codeplan-usage] page key: secret unavailable, random for this start:', e?.message || e);
      return randomBytes(24).toString('hex');
    }
  })();

  const guard = (req, res) => {
    const got = String(req.headers['x-cp-key'] || '');
    const want = pageKey;
    if (got.length !== want.length) {
      logReq(`guard reject len got=${got.length} want=${want.length} got=${got.slice(0, 8) || '-'} want=${want.slice(0, 8)}`);
      json(res, 403, { error: 'not this page' });
      return false;
    }
    const a = Buffer.from(got), b = Buffer.from(want);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      logReq(`guard reject mismatch got=${got.slice(0, 8)} want=${want.slice(0, 8)}`);
      json(res, 403, { error: 'not this page' });
      return false;
    }
    return true;
  };

  const readBody = async (req) => {
    const chunks = [];
    for await (const c of req) {
      chunks.push(c);
      if (chunks.reduce((n, x) => n + x.length, 0) > 64 * 1024) throw new Error('body too large');
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
  };

  // 页面版本戳（ui 文件的最近修改时间）：页面发现自己在跑旧代码就自动重载一次。
  const uiStamp = () => {
    try {
      const files = ['index.html', 'app.js', 'style.css'].map((f) => path.join(UI_DIR, f));
      return String(Math.max(...files.map((f) => statSync(f).mtimeMs)));
    } catch {
      return '0';
    }
  };

  const serveStatic = async (res, name) => {
    const file = path.join(UI_DIR, name);
    if (!path.resolve(file).startsWith(path.resolve(UI_DIR))) { res.writeHead(403); return res.end(); }
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  };

  // magpie 的插件页是 sandbox="allow-scripts" 的 frame：导航到本服务后仍是
  // opaque origin（Origin: null，没有 cookie / storage），所以页面 fetch 是跨源，
  // 必须给 ACAO，且预检（自定义头 x-cp-key）要放行。只放行 null 与「本服务实际端口」
  // 的 loopback origin，其它本机端口与远端 origin 一律不给。
  const boundPort = () => {
    const a = server.address();
    return typeof a === 'object' && a ? a.port : listenPort;
  };
  const loopbackOrigin = (o) => {
    const port = boundPort();
    return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}` || o === `http://[::1]:${port}`;
  };
  const originAllowed = (req) => {
    const o = req.headers.origin;
    if (o === undefined) return ''; // 非浏览器请求（curl 等），不需要 ACAO
    if (o === 'null') return 'null';
    return loopbackOrigin(o) ? o : null;
  };
  const applyCors = (req, res) => {
    const allow = originAllowed(req);
    if (allow === null) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('cross-origin reads not allowed');
      return false;
    }
    if (allow) {
      res.setHeader('Access-Control-Allow-Origin', allow);
      res.setHeader('Vary', 'Origin');
    }
    return true;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${listenPort}`);
    const p = url.pathname;
    try {
      if (p === '/' || p === '/index.html') {
        logReq(`page served key=${pageKey.slice(0, 8)}`);
        const html = await readFile(path.join(UI_DIR, 'index.html'), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(html
          .replace('__CP_KEY_PLACEHOLDER__', pageKey)
          .replace('__CP_UI_PLACEHOLDER__', uiStamp()));
      }
      if (p === '/app.js' || p === '/style.css' || p === '/icon.svg') return serveStatic(res, p.slice(1));

      if (p === '/health') return json(res, 200, { ok: true, service: 'codeplan-usage' });

      if (p.startsWith('/api/')) {
        logReq(`${req.method} ${p} origin=${req.headers.origin ?? '-'} key=${String(req.headers['x-cp-key'] || '').slice(0, 8) || '-'}`);
        if (!applyCors(req, res)) return;
        if (req.method === 'OPTIONS') {
          const pre = {
            'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'x-cp-key, content-type',
            'Access-Control-Max-Age': '86400',
          };
          // Chrome 的 Local Network Access 预检（opaque origin 可能被当成非本机）
          if (String(req.headers['access-control-request-private-network'] || '') === 'true') {
            pre['Access-Control-Allow-Private-Network'] = 'true';
          }
          res.writeHead(204, pre);
          return res.end();
        }
        if (!guard(req, res)) return;
        const auth = { token: String(cfg.token || '').trim(), cookie: String(cfg.cookie || '').trim() };

        if (p === '/api/state' && req.method === 'GET') {
          const range = currentMonthRange();
          return json(res, 200, {
            base: baseOf(),
            hasToken: !!auth.token,
            hasCookie: !!auth.cookie,
            range,
            configFile: CONFIG_FILE,
            ui: uiStamp(),
          });
        }

        if (p === '/api/config' && req.method === 'POST') {
          const body = await readBody(req);
          const token = typeof body.token === 'string' ? body.token.trim() : auth.token;
          const cookie = typeof body.cookie === 'string' ? body.cookie.trim() : auth.cookie;
          const next = { base: baseOf(), token, cookie };
          const range = currentMonthRange();
          const check = await ask(next.base, next, 'console/overview/summary', {
            start_date: range.startDate, end_date: range.endDate,
          });
          if (!check.ok) {
            const msg = unauthorized(check) || check.error;
            logReq(`config verify failed status=${check.status} msg=${msg}`);
            return json(res, 200, { ok: false, error: msg });
          }
          logReq(`config saved hasToken=${!!token} hasCookie=${!!cookie}`);
          cfg = saveConfig(next);
          return json(res, 200, { ok: true, hasToken: !!cfg.token, hasCookie: !!cfg.cookie });
        }

        if (p === '/api/config' && req.method === 'DELETE') {
          cfg = saveConfig({ base: baseOf(), token: '', cookie: '' });
          return json(res, 200, { ok: true });
        }

        if (p === '/api/overview' && req.method === 'GET') {
          if (!auth.token && !auth.cookie) {
            return json(res, 401, { error: '还没有 token：点右上角「设置」粘贴 console token。' });
          }
          const range = currentMonthRange();
          const base = baseOf();
          const qs = overviewQueries(range);
          const names = Object.keys(qs);
          const results = await Promise.all(names.map(async (name) => {
            const [ep, params] = qs[name];
            const r = await ask(base, auth, ep, params);
            return [name, r];
          }));
          const sections = {};
          let authError = '';
          for (const [name, r] of results) {
            if (r.ok) sections[name] = { ok: true, data: r.data };
            else {
              sections[name] = { ok: false, status: r.status, error: unauthorized(r) || r.error };
              if (/登录态失效/.test(sections[name].error || '') && !authError) authError = sections[name].error;
            }
          }
          return json(res, 200, {
            ok: !authError,
            error: authError || undefined,
            base,
            range,
            fetchedAt: new Date().toISOString(),
            sections,
          });
        }

        if (p === '/api/raw' && req.method === 'GET') {
          if (!auth.token && !auth.cookie) return json(res, 401, { error: 'no token' });
          const ep = String(url.searchParams.get('ep') || '');
          if (!RAW_PATHS.includes(ep)) return json(res, 400, { error: 'unknown endpoint' });
          const range = currentMonthRange();
          const params = { start_date: range.startDate, end_date: range.endDate };
          for (const [k, v] of url.searchParams) {
            if (k !== 'ep' && k !== 'days' && v !== '') params[k] = v;
          }
          const r = await ask(baseOf(), auth, `console/overview/${ep}`, params);
          return json(res, 200, r.ok ? { ok: true, data: r.data } : { ok: false, error: unauthorized(r) || r.error });
        }

        return json(res, 404, { error: 'not found' });
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    } catch (e) {
      console.error('[codeplan-usage]', e);
      json(res, 500, { error: String((e && e.message) || e) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', resolve);
  });
  const actual = server.address();
  const p = typeof actual === 'object' && actual ? actual.port : listenPort;
  console.log(`[codeplan-usage] listening on http://127.0.0.1:${p}/ · config ${CONFIG_FILE}`);
  return p;
}
