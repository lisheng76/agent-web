#!/usr/bin/env node
/**
 * agent-gateway —— agent-web 多用户网关
 *
 * 职责：
 *   1. 解析用户配置，按令牌/Cookie 鉴权并定位用户；
 *   2. 为每个用户懒启动一个独立的 agent-web worker 进程（127.0.0.1 随机端口 + IPC 握手）；
 *   3. 把 HTTP / SSE 请求反向代理到该用户的 worker，并做空闲回收、上限控制与崩溃重启；
 *   4. 未配置用户文件时，以单用户模式代理一个 worker，保持与旧版一致的使用方式。
 *
 * 启动：
 *   node agent-gateway.mjs
 *   AGENT_WEB_USERS_FILE=./users.json PORT=8090 HOST=0.0.0.0 node agent-gateway.mjs
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import process from "node:process";
import { fork } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(SCRIPT_DIR, "agent-web.mjs");
const PORT = Number(process.env.PORT || 8090);
const HOST = process.env.HOST || "127.0.0.1";

function envVar(name) {
  const a = process.env["AGENT_WEB_" + name];
  const b = process.env["PI_WEB_" + name];
  if (a !== undefined && a !== "") return a;
  if (b !== undefined && b !== "") return b;
  return "";
}
function positiveInt(value, def, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a == null ? "" : a), "utf8");
  const y = Buffer.from(String(b == null ? "" : b), "utf8");
  if (!x.length || x.length !== y.length) return false;
  try { return timingSafeEqual(x, y); } catch { return false; }
}
function sha256(value) {
  return createHash("sha256").update(String(value == null ? "" : value)).digest("hex");
}
function cookieValue(req, name) {
  const raw = String((req.headers && req.headers.cookie) || "");
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() !== name) continue;
    const value = part.slice(idx + 1).trim();
    try { return decodeURIComponent(value); } catch { return value; }
  }
  return "";
}
function sendJson(res, status, obj) {
  if (res.headersSent) {
    try { res.end(); } catch { /* ignore */ }
    return;
  }
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}
async function readBody(req, limit = 64 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("请求体过大");
    chunks.push(chunk);
  }
  if (!size) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/* ------------------------- 用户配置 ------------------------- */

function normalizeUser(raw, defaults, baseDir, index) {
  if (!raw || typeof raw !== "object") throw new Error("users[" + index + "] 不是对象");
  const id = String(raw.id || raw.username || "").trim();
  if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) {
    throw new Error("users[" + index + "] id 无效（仅允许字母/数字/._-）：" + id);
  }
  const name = String(raw.name || raw.displayName || id);
  const token = String(raw.token || "").trim();
  const tokenHash = String(raw.tokenHash || raw.token_hash || "").trim();
  if (!token && !tokenHash) throw new Error("用户 " + id + " 缺少 token 或 tokenHash");
  const root = path.resolve(baseDir, String((defaults && defaults.workspaceRoot) || "data"));
  const dataDir = raw.dataDir ? path.resolve(baseDir, String(raw.dataDir)) : path.join(root, id);
  const workspace = raw.workspace
    ? path.resolve(baseDir, String(raw.workspace))
    : path.join(dataDir, "workspace");
  const stateFile = raw.state
    ? path.resolve(baseDir, String(raw.state))
    : path.join(dataDir, "state.json");
  const historyDir = raw.historyDir
    ? path.resolve(baseDir, String(raw.historyDir))
    : path.join(dataDir, "history");
  const agentsFile = raw.agentsFile
    ? path.resolve(baseDir, String(raw.agentsFile))
    : path.join(dataDir, "agents.json");
  return {
    id,
    name,
    token,
    tokenHash,
    workspace,
    stateFile,
    historyDir,
    agentsFile,
    role: String(raw.role || "user"),
    disabled: raw.disabled === true || raw.enabled === false,
    maxConcurrent: positiveInt(raw.maxConcurrent || (defaults && defaults.maxConcurrent), 4, 1, 64),
    multiUser: true,
    stateExplicit: true,
    historyExplicit: true,
    agentsExplicit: true,
  };
}

function singleUserConfig() {
  const cwd = path.resolve(envVar("CWD") || process.cwd());
  const token = envVar("TOKEN");
  const tokenHash = String(process.env.AGENT_WEB_TOKEN_HASH || process.env.PI_WEB_TOKEN_HASH || "").trim();
  const explicitState = envVar("STATE");
  const stateFile = explicitState ? path.resolve(cwd, explicitState) : path.join(os.homedir(), ".agent-web-state.json");
  const explicitHistory = envVar("HISTORY_DIR");
  const historyDir = explicitHistory ? path.resolve(cwd, explicitHistory) : path.join(path.dirname(stateFile), ".agent-web-history");
  const explicitAgents = envVar("AGENTS_FILE");
  return {
    id: "local",
    name: "本机用户",
    token,
    tokenHash,
    workspace: cwd,
    stateFile,
    historyDir,
    agentsFile: explicitAgents ? path.resolve(cwd, explicitAgents) : path.join(cwd, ".agent-web-agents.json"),
    role: "admin",
    disabled: false,
    maxConcurrent: positiveInt(envVar("MAX_CONCURRENT"), 4, 1, 64),
    multiUser: false,
    stateExplicit: !!explicitState,
    historyExplicit: !!explicitHistory,
    agentsExplicit: !!explicitAgents,
  };
}

function loadConfig() {
  const inline = envVar("USERS");
  const file = envVar("USERS_FILE");
  if (!inline && !file) {
    const user = singleUserConfig();
    return {
      multiUser: false,
      baseDir: process.cwd(),
      users: [user],
      defaults: { workerIdleMs: 30 * 60 * 1000, maxWorkers: 16 },
    };
  }
  let raw;
  let baseDir = process.cwd();
  if (inline) {
    try {
      raw = JSON.parse(inline);
    } catch (err) {
      throw new Error("AGENT_WEB_USERS 不是有效 JSON：" + err.message);
    }
  } else {
    const abs = path.resolve(file);
    baseDir = path.dirname(abs);
    try {
      const st = fs.statSync(abs);
      if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
        console.warn("[gateway] 警告：用户文件权限过宽，建议 chmod 600 " + abs);
      }
      raw = JSON.parse(fs.readFileSync(abs, "utf8"));
    } catch (err) {
      throw new Error("无法读取用户文件 " + abs + "：" + err.message);
    }
  }
  const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.users) ? raw.users : [];
  const defaults = (!Array.isArray(raw) && raw && raw.defaults) || {};
  const users = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const u = normalizeUser(list[i], defaults, baseDir, i);
    if (seen.has(u.id)) throw new Error("用户 ID 重复：" + u.id);
    seen.add(u.id);
    users.push(u);
  }
  if (!users.length) throw new Error("用户文件里没有配置任何用户");
  return {
    multiUser: true,
    baseDir,
    users,
    defaults: {
      workerIdleMs: positiveInt(defaults.workerIdleMs, 30 * 60 * 1000, 5000, 24 * 3600 * 1000),
      maxWorkers: positiveInt(defaults.maxWorkers, 16, 1, 256),
    },
  };
}

let CONFIG;
try {
  CONFIG = loadConfig();
} catch (err) {
  console.error("[gateway] 配置错误：" + ((err && err.message) || err));
  process.exit(1);
}
const USERS = CONFIG.users;
const MULTI_USER = CONFIG.multiUser;
const WORKER_IDLE_MS = CONFIG.defaults.workerIdleMs;
const MAX_WORKERS = CONFIG.defaults.maxWorkers;

/* ------------------------- 鉴权 ------------------------- */

function userTokenMatches(user, candidate) {
  if (!candidate) return false;
  if (user.token) return safeEqual(candidate, user.token);
  if (user.tokenHash) {
    const expected = user.tokenHash.replace(/^sha256:/i, "").toLowerCase();
    return safeEqual(sha256(candidate), expected);
  }
  return false;
}
function authCandidates(req, url) {
  const h = String(req.headers.authorization || "");
  return [
    url.searchParams.get("token") || "",
    h.startsWith("Bearer ") ? h.slice(7) : "",
    req.headers["x-agent-web-token"] || req.headers["x-pi-token"] || "",
    cookieValue(req, "agent_web_token"),
  ];
}
function authenticate(req, url) {
  const candidates = authCandidates(req, url).filter(Boolean);
  for (const user of USERS) {
    if (user.disabled) continue;
    for (const candidate of candidates) {
      if (userTokenMatches(user, candidate)) return { user, token: candidate };
    }
  }
  // 单用户且未配置令牌：直接放行
  if (!MULTI_USER && !USERS[0].token && !USERS[0].tokenHash) {
    return { user: USERS[0], token: "" };
  }
  return null;
}
function authRequired() {
  return MULTI_USER || !!(USERS[0] && (USERS[0].token || USERS[0].tokenHash));
}

/* ------------------------- Worker 池 ------------------------- */

/** @type {Map<string, {user:any, child:any, port:number, lastUsed:number, active:number, ready:boolean, starting:Promise<any>|null}>} */
const workers = new Map();

function workerEnvFor(user) {
  const env = Object.assign({}, process.env);
  // 不要把网关自身的多用户配置（含全部用户令牌）与旧前缀令牌泄露给单个用户的 worker。
  for (const key of [
    "AGENT_WEB_USERS",
    "AGENT_WEB_USERS_FILE",
    "PI_WEB_USERS",
    "PI_WEB_USERS_FILE",
    "AGENT_WEB_GATEWAY_VERBOSE",
    "AGENT_WEB_GATEWAY_PORT",
    "AGENT_WEB_TOKEN",
    "AGENT_WEB_TOKEN_HASH",
    "PI_WEB_TOKEN",
    "PI_WEB_TOKEN_HASH",
  ]) {
    delete env[key];
  }
  env.AGENT_WEB_WORKER = "1";
  env.AGENT_WEB_MULTI_USER = "1";
  env.AGENT_WEB_USER_ID = user.id;
  env.AGENT_WEB_USER_NAME = user.name;
  env.AGENT_WEB_MAX_CONCURRENT = String(user.maxConcurrent || 4);
  env.AGENT_WEB_MDNS = "0";
  env.AGENT_WEB_CWD = user.workspace;
  if (user.multiUser || user.stateExplicit) env.AGENT_WEB_STATE = user.stateFile;
  if (user.multiUser || user.historyExplicit) env.AGENT_WEB_HISTORY_DIR = user.historyDir;
  if (user.multiUser || user.agentsExplicit) env.AGENT_WEB_AGENTS_FILE = user.agentsFile;
  if (user.token) env.AGENT_WEB_TOKEN = user.token;
  if (user.tokenHash) env.AGENT_WEB_TOKEN_HASH = user.tokenHash;
  return env;
}

function ensureUserDirs(user) {
  fs.mkdirSync(user.workspace, { recursive: true, mode: 0o700 });
  if (user.multiUser || user.stateExplicit) fs.mkdirSync(path.dirname(user.stateFile), { recursive: true, mode: 0o700 });
  if (user.multiUser || user.historyExplicit) fs.mkdirSync(user.historyDir, { recursive: true, mode: 0o700 });
  if (user.multiUser || user.agentsExplicit) fs.mkdirSync(path.dirname(user.agentsFile), { recursive: true, mode: 0o700 });
}

function spawnWorkerProcess(user, handle) {
  ensureUserDirs(user);
  const child = fork(WORKER_SCRIPT, [], {
    env: workerEnvFor(user),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  handle.child = child;
  if (child.stdout) child.stdout.on("data", (c) => process.stdout.write("[" + user.id + "] " + c));
  if (child.stderr) child.stderr.on("data", (c) => process.stderr.write("[" + user.id + "] " + c));
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => done(new Error("worker 启动超时（15s）")), 15000);
    if (timer.unref) timer.unref();
    function done(err, port) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("message", onMsg);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      if (err) reject(err);
      else resolve(port);
    }
    function onMsg(msg) {
      if (msg && msg.type === "ready" && msg.port) done(null, Number(msg.port));
    }
    function onExit(code, signal) {
      done(new Error("worker 提前退出（" + (code != null ? "退出码 " + code : signal) + "）"));
    }
    function onError(err) {
      done(err);
    }
    child.on("message", onMsg);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function stopWorker(handle, signal) {
  if (!handle || !handle.child) return;
  const child = handle.child;
  const fallbackMs = signal === "SIGKILL" ? 0 : 3000;
  if (fallbackMs > 0 && child.connected) {
    // Windows 下直接 kill 子进程不会触发 SIGTERM，先走 IPC 让 worker 优雅退出并回收 CLI 子进程。
    try {
      child.send({ type: "shutdown" });
    } catch {
      /* ignore */
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, fallbackMs);
    if (timer.unref) timer.unref();
    return;
  }
  try {
    child.kill(signal || "SIGTERM");
  } catch {
    /* ignore */
  }
}

function evictForCapacity() {
  if (workers.size < MAX_WORKERS) return true;
  const idle = Array.from(workers.values())
    .filter((h) => h.ready && h.active === 0 && h.child && h.child.exitCode === null)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  if (!idle.length) return false;
  const victim = idle[0];
  workers.delete(victim.user.id);
  stopWorker(victim, "SIGTERM");
  console.log("[gateway] 回收空闲 worker 以腾出容量: user=" + victim.user.id);
  return true;
}

async function getWorker(user) {
  const existing = workers.get(user.id);
  if (existing) {
    if (existing.ready && existing.child && existing.child.exitCode === null) {
      existing.lastUsed = Date.now();
      return existing;
    }
    if (existing.starting) return await existing.starting;
    workers.delete(user.id);
  }
  if (!evictForCapacity()) {
    const err = new Error("worker 数量已达上限（" + MAX_WORKERS + "），请稍后再试");
    err.status = 503;
    throw err;
  }
  const handle = {
    user,
    child: null,
    port: 0,
    lastUsed: Date.now(),
    active: 0,
    ready: false,
    starting: null,
  };
  workers.set(user.id, handle);
  handle.starting = (async () => {
    try {
      const port = await spawnWorkerProcess(user, handle);
      handle.port = port;
      handle.ready = true;
      handle.starting = null;
      handle.child.once("exit", (code, signal) => {
        if (workers.get(user.id) === handle) workers.delete(user.id);
        if (process.env.AGENT_WEB_GATEWAY_VERBOSE === "1") {
          console.log("[gateway] worker 退出: user=" + user.id + " code=" + code + " signal=" + signal);
        }
      });
      return handle;
    } catch (err) {
      handle.starting = null;
      if (workers.get(user.id) === handle) workers.delete(user.id);
      stopWorker(handle, "SIGKILL");
      throw err;
    }
  })();
  return await handle.starting;
}

/* ------------------------- 反向代理 ------------------------- */

async function proxyToUser(req, res, auth) {
  const user = auth.user;
  let handle;
  try {
    handle = await getWorker(user);
  } catch (err) {
    return sendJson(res, err.status || 502, { ok: false, error: String((err && err.message) || err) });
  }
  handle.active++;
  handle.lastUsed = Date.now();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    handle.active = Math.max(0, handle.active - 1);
    handle.lastUsed = Date.now();
  };
  res.on("finish", release);
  res.on("error", release);

  const headers = Object.assign({}, req.headers, {
    host: "127.0.0.1:" + handle.port,
    "x-agent-web-user": user.id,
  });
  const proxyReq = http.request(
    {
      host: "127.0.0.1",
      port: handle.port,
      method: req.method,
      path: req.url,
      headers,
      timeout: 0,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
      proxyRes.on("error", () => {
        try { res.end(); } catch { /* ignore */ }
      });
    }
  );
  proxyReq.on("error", (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { ok: false, error: "worker 连接失败：" + String((err && err.message) || err) });
    } else {
      try { res.end(); } catch { /* ignore */ }
    }
  });
  // 浏览器关闭页面/取消 SSE 时，同步断开上游 worker 连接，避免 worker 侧会话与订阅泄漏。
  res.on("close", () => {
    release();
    if (!res.writableEnded) {
      try { proxyReq.destroy(); } catch { /* ignore */ }
    }
  });
  req.on("aborted", () => {
    try { proxyReq.destroy(); } catch { /* ignore */ }
  });
  req.on("error", () => {
    try { proxyReq.destroy(); } catch { /* ignore */ }
  });
  req.pipe(proxyReq);
}

/* ------------------------- HTTP 服务 ------------------------- */

function publicUser(user) {
  return {
    ok: true,
    id: user.id,
    name: user.name,
    role: user.role,
    workspace: user.workspace,
    multiUser: !!user.multiUser,
    tokenRequired: authRequired(),
  };
}

/* ------------------------- 登录限速 ------------------------- */

const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILS = positiveInt(process.env.AGENT_WEB_LOGIN_MAX_FAILS || process.env.PI_WEB_LOGIN_MAX_FAILS, 20, 1, 1000);
const loginFailures = new Map();
function loginRlKey(req) {
  return String((req.socket && req.socket.remoteAddress) || "unknown");
}
function loginRetryAfterMs(key) {
  const rec = loginFailures.get(key);
  if (!rec) return 0;
  const now = Date.now();
  if (now - rec.first >= LOGIN_WINDOW_MS) {
    loginFailures.delete(key);
    return 0;
  }
  if (rec.count < LOGIN_MAX_FAILS) return 0;
  return LOGIN_WINDOW_MS - (now - rec.first);
}
function recordLoginFailure(key) {
  const now = Date.now();
  const rec = loginFailures.get(key);
  if (!rec || now - rec.first >= LOGIN_WINDOW_MS) {
    loginFailures.set(key, { count: 1, first: now });
    return;
  }
  rec.count++;
}
const loginRlTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, rec] of loginFailures) {
    if (now - rec.first >= LOGIN_WINDOW_MS) loginFailures.delete(key);
  }
}, 60 * 1000);
if (loginRlTimer.unref) loginRlTimer.unref();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        mode: MULTI_USER ? "multi-user" : "single-user",
        users: USERS.length,
        workers: Array.from(workers.values()).filter((h) => h.ready).length,
        maxWorkers: MAX_WORKERS,
        at: Date.now(),
      });
    }

    if (req.method === "POST" && pathname === "/api/login") {
      const rlKey = loginRlKey(req);
      const retryMs = loginRetryAfterMs(rlKey);
      if (retryMs > 0) {
        res.writeHead(429, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Retry-After": String(Math.ceil(retryMs / 1000)),
        });
        res.end(JSON.stringify({ ok: false, error: "登录尝试过于频繁，请稍后再试" }));
        return;
      }
      let body = {};
      try { body = await readBody(req, 1024 * 1024); } catch { body = {}; }
      const token = String((body && body.token) || "");
      let matched = null;
      for (const user of USERS) {
        if (!user.disabled && userTokenMatches(user, token)) {
          matched = user;
          break;
        }
      }
      if (!matched) {
        recordLoginFailure(rlKey);
        return sendJson(res, 401, { ok: false, error: "令牌无效" });
      }
      loginFailures.delete(rlKey);
      const secure = (req.socket && req.socket.encrypted) || String(req.headers["x-forwarded-proto"] || "") === "https" ? "; Secure" : "";
      const cookie = "agent_web_token=" + encodeURIComponent(token) + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000" + secure;
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": cookie,
      });
      res.end(JSON.stringify({ ok: true, user: { id: matched.id, name: matched.name, role: matched.role } }));
      return;
    }

    if (req.method === "POST" && pathname === "/api/logout") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": "agent_web_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // 页面与图标允许未登录访问（登录遮罩需要页面），其余 API 必须鉴权。
    const isPublicPage = req.method === "GET" && (pathname === "/" || pathname === "/index.html" || pathname === "/favicon.ico");
    const auth = authenticate(req, url);

    if (pathname === "/api/me") {
      if (!auth) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      return sendJson(res, 200, publicUser(auth.user));
    }

    if (!auth && !isPublicPage) {
      if (pathname.startsWith("/api/") || pathname.startsWith("/preview")) {
        return sendJson(res, 401, { ok: false, error: "unauthorized" });
      }
      return sendJson(res, 401, { ok: false, error: "unauthorized" });
    }

    let effective = auth;
    if (!effective && isPublicPage) {
      // 公开页面由第一个可用用户的 worker 提供；不会泄露任何数据。
      const first = USERS.find((u) => !u.disabled);
      if (!first) return sendJson(res, 503, { ok: false, error: "没有可用用户" });
      effective = { user: first, token: "" };
    }

    if (req.method === "GET" && pathname === "/api/status" && !MULTI_USER) {
      // 单用户模式也把版本信息透交给 worker，保持行为一致；这里无需特殊处理。
    }

    await proxyToUser(req, res, effective);
  } catch (err) {
    sendJson(res, (err && err.status) || 500, { ok: false, error: String((err && err.message) || err) });
  }
});

/* ------------------------- 生命周期 ------------------------- */

const reaperInterval = Math.max(1000, Math.min(60000, Math.floor(WORKER_IDLE_MS / 2)));
const reaper = setInterval(() => {
  const now = Date.now();
  for (const handle of Array.from(workers.values())) {
    if (!handle.ready) continue;
    if (handle.active > 0) continue;
    if (now - handle.lastUsed < WORKER_IDLE_MS) continue;
    workers.delete(handle.user.id);
    stopWorker(handle, "SIGTERM");
    if (process.env.AGENT_WEB_GATEWAY_VERBOSE === "1") {
      console.log("[gateway] 空闲回收 worker: user=" + handle.user.id);
    }
  }
}, reaperInterval);
if (reaper.unref) reaper.unref();

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[gateway] 收到 " + signal + "，正在关闭 " + workers.size + " 个 worker…");
  for (const handle of workers.values()) stopWorker(handle, "SIGTERM");
  workers.clear();
  try { server.close(); } catch { /* ignore */ }
  setTimeout(() => process.exit(0), 3500).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", (err) => {
  console.error(new Date().toISOString() + " [gateway] uncaughtException:", err && err.stack ? err.stack : err);
});
process.on("unhandledRejection", (err) => {
  console.error(new Date().toISOString() + " [gateway] unhandledRejection:", err && err.stack ? err.stack : err);
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;
server.requestTimeout = 0;
server.on("clientError", (err, socket) => {
  try { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); } catch { /* ignore */ }
});
server.on("error", (err) => {
  console.error(new Date().toISOString() + " [gateway] server error:", err && err.stack ? err.stack : err);
});

server.listen(PORT, HOST, () => {
  const shown = HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST;
  console.log("agent-gateway 已启动: http://" + shown + ":" + PORT);
  console.log("模式: " + (MULTI_USER ? "多用户（每用户独立 worker）" : "单用户兼容模式") + "，用户数: " + USERS.length + "，最大 worker: " + MAX_WORKERS + "，空闲回收: " + Math.round(WORKER_IDLE_MS / 1000) + "s");
  if (MULTI_USER) {
    for (const u of USERS) {
      if (u.disabled) continue;
      console.log("  - " + u.id + " (" + u.name + ") workspace=" + u.workspace + " maxConcurrent=" + u.maxConcurrent);
    }
  }
  if (HOST === "0.0.0.0" || HOST === "::") {
    for (const name of Object.keys(os.networkInterfaces())) {
      for (const ni of os.networkInterfaces()[name] || []) {
        if (ni.family === "IPv4" && !ni.internal) {
          console.log("局域网访问: http://" + ni.address + ":" + PORT);
        }
      }
    }
  }
});
