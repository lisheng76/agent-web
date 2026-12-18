#!/usr/bin/env node
// agent-web.mjs —— 单文件、零依赖的多智能体网页控制台
// 用法:
//   node agent-web.mjs
//   浏览器打开 http://127.0.0.1:8090
// 环境变量:
//   PORT=8090 HOST=127.0.0.1 AGENT_WEB_TOKEN=xxxx AGENT_WEB_CWD=/path PI_BIN=pi AGENT_WEB_ARGS="--tools bash,read"
//   兼容旧前缀：上面的 AGENT_WEB_* 也可以写成 PI_WEB_*（两者等价，AGENT_WEB_* 优先）。
import http from "node:http";
import dgram from "node:dgram";
import net from "node:net";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import process from "node:process";

// 环境变量读取：优先 AGENT_WEB_<name>，兼容旧的 PI_WEB_<name>。
function envVar(name) {
  const v = process.env["AGENT_WEB_" + name];
  if (v != null && v !== "") return v;
  return process.env["PI_WEB_" + name] || "";
}
function envFlag(name, def) {
  const v = envVar(name);
  if (v === "") return def;
  return v !== "0" && v.toLowerCase() !== "false";
}
const PORT = Number(process.env.PORT || 8090);
const HOST = process.env.HOST || "127.0.0.1";
const TOKEN = envVar("TOKEN");
const CWD = envVar("CWD") || process.cwd();
const PI_BIN = process.env.PI_BIN || "pi";
const EXTRA_ARGS = envVar("ARGS").trim().split(/\s+/).filter(Boolean);
const STATE_FILE = (function () {
  const explicit = envVar("STATE");
  if (explicit) return explicit;
  const fresh = path.join(os.homedir(), ".agent-web-state.json");
  const legacy = path.join(os.homedir(), ".pi-web-state.json");
  // 改名后仍沿用旧状态文件，避免丢失已保存的会话与选择
  if (!fs.existsSync(fresh) && fs.existsSync(legacy)) return legacy;
  return fresh;
})();
function readStateFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
let savedState = readStateFile();
function persistState(patch) {
  savedState = Object.assign({}, savedState, patch || {});
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(savedState), { mode: 0o600 });
  } catch {
    /* 状态持久化只是重启恢复的便利功能，不阻塞主流程 */
  }
}
const INITIAL_SESSION_ID = process.env.PI_SESSION_ID || savedState.sessionId || "";
const PREVIEW_KEY = TOKEN ? randomUUID().replace(/-/g, "") : "";

/* ------------------------- 工作区文件服务 ------------------------- */

const WORKSPACE = path.resolve(CWD);
let WORKSPACE_REAL = WORKSPACE;
try {
  WORKSPACE_REAL = fs.realpathSync(WORKSPACE);
} catch {
  /* 工作区不存在时，后续文件 API 会报错 */
}
const SKIP_NAMES = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", ".cache"]);
const MAX_TEXT_SIZE = 2 * 1024 * 1024;
const MAX_UPLOAD_SIZE = 8 * 1024 * 1024;
const MAX_LIST_ENTRIES = 2000;

const MIME_BY_EXT = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".bmp": "image/bmp", ".ico": "image/x-icon", ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".xhtml": "application/xhtml+xml; charset=utf-8", ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8", ".py": "text/x-python; charset=utf-8",
  ".c": "text/x-c; charset=utf-8", ".cpp": "text/x-c++; charset=utf-8",
  ".h": "text/x-c; charset=utf-8", ".java": "text/x-java; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8", ".tsx": "text/typescript; charset=utf-8",
  ".jsx": "text/javascript; charset=utf-8", ".csv": "text/csv; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8", ".yaml": "text/yaml; charset=utf-8",
  ".sh": "text/x-sh; charset=utf-8", ".log": "text/plain; charset=utf-8",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".mp4": "video/mp4", ".webm": "video/webm",
};
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function insideWorkspace(abs) {
  return abs === WORKSPACE_REAL || abs.startsWith(WORKSPACE_REAL + path.sep);
}

function toRelPath(abs) {
  return path.relative(WORKSPACE_REAL, abs).split(path.sep).join("/");
}

function resolveUserPath(rel) {
  const clean = String(rel == null ? "" : rel).replace(/\\/g, "/");
  if (clean.includes("\0")) throw httpError(400, "非法路径");
  const abs = path.resolve(WORKSPACE_REAL, clean.replace(/^\/+/, ""));
  if (!insideWorkspace(abs)) throw httpError(403, "路径超出工作区");
  return abs;
}

async function resolveExisting(rel) {
  const abs = resolveUserPath(rel);
  let real;
  try {
    real = await fsp.realpath(abs);
  } catch {
    throw httpError(404, "文件或目录不存在");
  }
  if (!insideWorkspace(real)) throw httpError(403, "路径超出工作区");
  return real;
}

async function resolveForCreate(rel) {
  const abs = resolveUserPath(rel);
  if (abs === WORKSPACE_REAL) throw httpError(403, "不能操作工作区根目录");
  const parent = path.dirname(abs);
  let realParent;
  try {
    realParent = await fsp.realpath(parent);
  } catch {
    throw httpError(404, "目标目录不存在");
  }
  if (!insideWorkspace(realParent)) throw httpError(403, "路径超出工作区");
  const full = path.join(realParent, path.basename(abs));
  if (!insideWorkspace(full) || full === WORKSPACE_REAL) throw httpError(403, "路径超出工作区");
  return full;
}

function mimeForFile(name) {
  return MIME_BY_EXT[path.extname(name).toLowerCase()] || "application/octet-stream";
}

function previewCookieOk(req) {
  if (!TOKEN) return true;
  const raw = String(req.headers.cookie || "");
  return raw.split(";").some((part) => part.trim() === "pi_preview=" + PREVIEW_KEY);
}

function previewBasePath(relFile) {
  const dir = path.posix.dirname(String(relFile || "").replace(/\\/g, "/"));
  const segs = [];
  if (TOKEN) segs.push(TOKEN);
  if (dir && dir !== ".") segs.push(...dir.split("/").filter(Boolean));
  return "/preview/" + segs.map(encodeURIComponent).join("/") + "/";
}

function rewritePreviewRootUrls(text, base) {
  const prefix = (p) => {
    const bare = p.slice(1);
    if (/^(?:api|preview)(?:\/|$)/i.test(bare)) return null;
    return base + bare;
  };
  let out = text.replace(
    /(\s(?:src|href|action|poster|data)\s*=\s*)(["'])(\/(?!\/)[^"']*)\2/gi,
    (m, lead, quote, p) => {
      const next = prefix(p);
      return next == null ? m : lead + quote + next + quote;
    }
  );
  out = out.replace(
    /(\s(?:src|href|action|poster|data)\s*=\s*)(\/(?!\/)[^\s>]*)/gi,
    (m, lead, p) => {
      const next = prefix(p);
      return next == null ? m : lead + next;
    }
  );
  out = out.replace(/url\(\s*(["']?)(\/(?!\/)[^"')]*)\1\s*\)/gi, (m, quote, p) => {
    const next = prefix(p);
    return next == null ? m : "url(" + quote + next + quote + ")";
  });
  out = out.replace(/@import\s+(["'])(\/(?!\/)[^"']*)\1/gi, (m, quote, p) => {
    const next = prefix(p);
    return next == null ? m : "@import " + quote + next + quote;
  });
  return out;
}

const PREVIEW_STORAGE_SHIM =
  "<script data-pi-preview-storage>" +
  "(function(){" +
  "function makeStore(){" +
  "var data=Object.create(null);" +
  "var api={" +
  "getItem:function(k){k=String(k);return k in data?data[k]:null;}," +
  "setItem:function(k,v){data[String(k)]=String(v);}," +
  "removeItem:function(k){delete data[String(k)];}," +
  "clear:function(){data=Object.create(null);}," +
  "key:function(i){var keys=Object.keys(data);return i>=0&&i<keys.length?keys[i]:null;}" +
  "};" +
  "Object.defineProperty(api,'length',{get:function(){return Object.keys(data).length;}});" +
  "return api;" +
  "}" +
  "['localStorage','sessionStorage'].forEach(function(name){" +
  "try{void window[name];}catch(e){" +
  "var store=makeStore();" +
  "try{Object.defineProperty(window,name,{configurable:true,enumerable:true,get:function(){return store;}});}" +
  "catch(e2){try{window[name]=store;}catch(e3){}}" +
  "}" +
  "});" +
  "})();" +
  "</script>";

function injectPreviewStorageShim(html) {
  const tag = PREVIEW_STORAGE_SHIM;
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  const root = /<html\b[^>]*>/i.exec(html);
  if (root) {
    const at = root.index + root[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  const doctype = /<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype.index + doctype[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  return tag + html;
}

async function servePreviewFile(req, res, rel) {
  const real = await resolveExisting(rel);
  let target = real;
  let st = await fsp.stat(real);
  if (st.isDirectory()) {
    const indexFile = path.join(real, "index.html");
    try {
      const ist = await fsp.stat(indexFile);
      if (ist.isFile()) {
        target = indexFile;
        st = ist;
      }
    } catch {
      /* ignore */
    }
    if (st.isDirectory()) throw httpError(404, "目录中没有 index.html");
  }
  if (!st.isFile()) throw httpError(400, "不是普通文件");
  if (st.size > 20 * 1024 * 1024) throw httpError(413, "文件过大");
  const name = path.basename(target);
  const ext = path.extname(name).toLowerCase();
  let data = await fsp.readFile(target);
  const active = ext === ".html" || ext === ".htm" || ext === ".xhtml" || ext === ".svg";
  if (ext === ".html" || ext === ".htm" || ext === ".xhtml" || ext === ".css") {
    const base = previewBasePath(toRelPath(target));
    data = Buffer.from(rewritePreviewRootUrls(data.toString("utf8"), base), "utf8");
  }
  if (ext === ".html" || ext === ".htm" || ext === ".xhtml") {
    // 预览页运行在沙箱源里，部分浏览器会禁止 localStorage；提供内存存储兜底。
    data = Buffer.from(injectPreviewStorageShim(data.toString("utf8")), "utf8");
  }
  const headers = {
    "Content-Type": mimeForFile(name),
    "Content-Length": data.length,
    "Content-Disposition": "inline; filename*=UTF-8''" + encodeURIComponent(name),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
  };
  if (active) {
    // 网页预览隔离运行：允许脚本、表单和弹窗，但不授予主程序同源权限。
    headers["Content-Security-Policy"] =
      "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock";
  }
  if (TOKEN && PREVIEW_KEY) {
    headers["Set-Cookie"] = "pi_preview=" + PREVIEW_KEY + "; Path=/; HttpOnly; SameSite=Lax";
  }
  res.writeHead(200, headers);
  res.end(data);
}

async function listWorkspace(rel) {
  const dir = await resolveExisting(rel);
  const st = await fsp.stat(dir);
  if (!st.isDirectory()) throw httpError(400, "不是目录");
  const dirents = await fsp.readdir(dir, { withFileTypes: true });
  const entries = [];
  for (const d of dirents) {
    if (SKIP_NAMES.has(d.name)) continue;
    if (entries.length >= MAX_LIST_ENTRIES) break;
    const full = path.join(dir, d.name);
    let type = "other";
    let size = 0;
    let mtimeMs = 0;
    try {
      const lst = await fsp.lstat(full);
      size = lst.size;
      mtimeMs = lst.mtimeMs;
      if (d.isDirectory()) type = "dir";
      else if (d.isFile()) type = "file";
      else if (d.isSymbolicLink()) type = "symlink";
    } catch {
      continue;
    }
    entries.push({
      name: d.name,
      path: toRelPath(full),
      type,
      size,
      mtimeMs,
    });
  }
  entries.sort((a, b) => {
    const ad = a.type === "dir" ? 0 : 1;
    const bd = b.type === "dir" ? 0 : 1;
    if (ad !== bd) return ad - bd;
    return a.name.localeCompare(b.name, "zh-CN");
  });
  return { ok: true, path: toRelPath(dir), entries };
}

async function readWorkspaceFile(rel) {
  const real = await resolveExisting(rel);
  const st = await fsp.stat(real);
  if (st.isDirectory()) throw httpError(400, "这是目录");
  if (!st.isFile()) throw httpError(400, "不是普通文件");
  const name = path.basename(real);
  const ext = path.extname(name).toLowerCase();
  const base = { ok: true, path: toRelPath(real), name, size: st.size, mtimeMs: st.mtimeMs };
  if (IMAGE_EXTS.has(ext)) {
    return Object.assign(base, { kind: "image", mime: mimeForFile(name), editable: false });
  }
  if (ext === ".pdf") {
    return Object.assign(base, { kind: "pdf", mime: mimeForFile(name), editable: false });
  }
  if (st.size > MAX_TEXT_SIZE) {
    return Object.assign(base, { kind: "binary", mime: mimeForFile(name), editable: false, reason: "文件超过 2MB，不能在线编辑" });
  }
  const buf = await fsp.readFile(real);
  let binary = buf.includes(0);
  if (!binary) {
    const text = buf.toString("utf8");
    if (text.includes("\uFFFD")) binary = true;
    if (!binary) {
      return Object.assign(base, { kind: "text", mime: mimeForFile(name), editable: true, content: text });
    }
  }
  return Object.assign(base, { kind: "binary", mime: mimeForFile(name), editable: false });
}

async function writeWorkspaceFile(body) {
  const rel = body.path;
  if (typeof rel !== "string" || !rel.trim()) throw httpError(400, "缺少文件路径");
  let target;
  let exists = false;
  try {
    target = await resolveExisting(rel);
    const st = await fsp.stat(target);
    if (st.isDirectory()) throw httpError(400, "目标是目录，不能写入");
    exists = true;
  } catch (err) {
    if (err && err.status && err.status !== 404) throw err;
    target = await resolveForCreate(rel);
  }
  let buf;
  if (body.encoding === "base64") {
    if (typeof body.content !== "string") throw httpError(400, "缺少文件内容");
    buf = Buffer.from(body.content, "base64");
  } else {
    buf = Buffer.from(typeof body.content === "string" ? body.content : "", "utf8");
  }
  if (buf.length > MAX_UPLOAD_SIZE) throw httpError(413, "文件过大（最大 8MB）");
  const tmp = target + ".pi-web-tmp-" + randomUUID();
  try {
    await fsp.writeFile(tmp, buf, { mode: 0o644 });
    await fsp.rename(tmp, target);
  } catch (err) {
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw err;
  }
  const st = await fsp.stat(target);
  return { ok: true, path: toRelPath(target), created: !exists, size: st.size, mtimeMs: st.mtimeMs };
}

async function mkdirWorkspace(body) {
  const rel = body.path;
  if (typeof rel !== "string" || !rel.trim()) throw httpError(400, "缺少目录路径");
  const target = await resolveForCreate(rel);
  try {
    await fsp.mkdir(target);
  } catch (err) {
    if (err && err.code === "EEXIST") throw httpError(409, "目录已存在");
    throw err;
  }
  return { ok: true, path: toRelPath(target) };
}

async function deleteWorkspacePath(body) {
  const rel = body.path;
  if (typeof rel !== "string" || !rel.trim()) throw httpError(400, "缺少路径");
  const target = await resolveExisting(rel);
  if (target === WORKSPACE_REAL) throw httpError(403, "不能删除工作区根目录");
  await fsp.rm(target, { recursive: true, force: false });
  return { ok: true, path: toRelPath(target) };
}

/* ------------------------- Pi RPC 桥接 ------------------------- */

const sseClients = new Set();

class PiBridge {
  constructor(sessionId) {
    this.proc = null;
    this.pending = new Map();
    this.sessionId = sessionId === undefined ? INITIAL_SESSION_ID || null : sessionId || null;
    this.currentModel = null;
    this.busy = false;
    this.decoder = null;
    this.buf = "";
  }

  get subscribers() {
    return sseClients;
  }

  get alive() {
    return !!(this.proc && this.proc.exitCode === null && !this.proc.killed);
  }

  ensure() {
    if (this.alive) return;
    const args = ["--mode", "rpc"];
    if (this.sessionId) args.push("--session-id", this.sessionId);
    args.push(...EXTRA_ARGS);
    const proc = spawn(PI_BIN, args, { cwd: CWD, stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    this.decoder = new StringDecoder("utf8");
    this.buf = "";

    proc.stdout.on("data", (chunk) => this.onData(chunk));
    proc.stderr.on("data", (chunk) => process.stderr.write(chunk));

    proc.on("error", (err) => {
      if (this.proc === proc) this.proc = null;
      this.failPending("pi 启动失败: " + err.message);
      this.broadcast({ kind: "status", alive: false, error: String(err.message || err) });
    });

    proc.on("exit", (code, signal) => {
      if (this.proc === proc) this.proc = null;
      this.busy = false;
      this.failPending("pi 已退出 (" + (code ?? signal) + ")");
      this.broadcast({ kind: "status", alive: false, code, signal });
    });

    this.broadcast({ kind: "status", alive: true, pid: proc.pid });
  }

  failPending(reason) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ type: "response", id, success: false, error: reason });
    }
    this.pending.clear();
  }

  onData(chunk) {
    this.buf += this.decoder.write(chunk);
    let idx;
    while ((idx = this.buf.indexOf("\n")) !== -1) {
      let line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      this.onRecord(rec);
    }
  }

  onRecord(rec) {
    if (rec.type === "agent_start") this.busy = true;
    else if (rec.type === "agent_settled") this.busy = false;
    if (rec.type === "response" && rec.id && this.pending.has(rec.id)) {
      const p = this.pending.get(rec.id);
      this.pending.delete(rec.id);
      clearTimeout(p.timer);
      if (rec.success && rec.command === "get_state" && rec.data && rec.data.sessionId) {
        const oldSessionId = this.sessionId;
        this.sessionId = rec.data.sessionId;
        if (oldSessionId && oldSessionId !== this.sessionId && piBridges.get(oldSessionId) === this) {
          piBridges.delete(oldSessionId);
        }
        piBridges.set(this.sessionId, this);
        if (this === bridge) persistState({ sessionId: this.sessionId });
      }
      if (rec.success && rec.command === "get_state" && rec.data && rec.data.model) {
        this.currentModel = { provider: rec.data.model.provider || "", id: rec.data.model.id || "" };
      }
      if (rec.success && ["new_session", "switch_session", "fork", "clone"].includes(rec.command)) {
        this.send({ type: "get_state" }).catch(() => {});
      }
      p.resolve(rec);
    }
    if (selectedAgent === "pi" && this === bridge) this.broadcast({ kind: "pi", record: rec });
  }

  send(command, timeoutMs = 60000) {
    this.ensure();
    const id = randomUUID();
    const payload = Object.assign({}, command, { id });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ type: "response", id, command: command.type, success: false, error: "pi 响应超时" });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      try {
        this.proc.stdin.write(JSON.stringify(payload) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ type: "response", id, command: command.type, success: false, error: "写入失败: " + err.message });
      }
    });
  }

  sendNoWait(command) {
    this.ensure();
    const payload = Object.assign({}, command);
    if (!payload.id) payload.id = randomUUID();
    try {
      this.proc.stdin.write(JSON.stringify(payload) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  subscribe(res) {
    this.subscribers.add(res);
  }

  unsubscribe(res) {
    this.subscribers.delete(res);
  }

  broadcast(msg) {
    if (this !== bridge) return;
    const data = "data: " + JSON.stringify(msg) + "\n\n";
    for (const res of this.subscribers) {
      try {
        res.write(data);
      } catch {
        /* ignore */
      }
    }
  }

  shutdown() {
    const proc = this.proc;
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      try {
        proc.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }, 1500).unref();
    setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, 4000).unref();
  }
}

let bridge = new PiBridge(INITIAL_SESSION_ID || null);
const piBridges = new Map();
if (bridge.sessionId) piBridges.set(bridge.sessionId, bridge);
function piBridgeForSession(sessionId) {
  let b = piBridges.get(sessionId);
  if (!b) {
    b = new PiBridge(sessionId);
    piBridges.set(sessionId, b);
  }
  return b;
}
function anyPiRunning() {
  for (const b of piBridges.values()) {
    if (b && b.busy) return true;
  }
  return !!bridge.busy;
}

/* ------------------------- 智能体探测与多智能体切换 ------------------------- */

function loadCodexEnvFiles() {
  const dir = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".env"));
  } catch {
    return;
  }
  for (const file of files) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(dir, file), "utf8");
    } catch {
      continue;
    }
    for (const rawLine of text.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("export ")) line = line.slice(7).trim();
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = val;
    }
  }
}
loadCodexEnvFiles();

// 接入新智能体的约定（保证所有智能体回复都是流式输出 + 进入历史会话列表）：
// 1. 必须使用该智能体的增量接口（delta / SSE / JSON-RPC 通知），收到增量就调用
//    rt.appendText(delta) / rt.appendThinking(delta)，不要等整段回复完成后才输出；
//    只有对方确实不提供增量时，才在完成事件里整段补上（参考 startCodexAppServerPrompt）。
// 2. 工具调用用 tool_execution_start / tool_execution_end 事件实时推送。
// 3. 结束时调用 finalizeExternalRun / finishExternalRun，会自动写入通用会话存档；
//    若智能体有自己的会话存储，再在 HISTORY_PROVIDERS 里登记 list/get/switchTo。
const AGENT_DEFS = {
  pi: { name: "Pi", bin: () => PI_BIN },
  codex: { name: "Codex", bin: () => "codex" },
  opencode: { name: "OpenCode", bin: () => "opencode" },
};
const AGENT_ORDER = ["pi", "codex", "opencode"];
const agentRuntime = {
  codex: { proc: null, sessionId: null, history: [] },
  opencode: { proc: null, run: null, sessionId: null, history: [] },
};
const opencodeContexts = new Map();
function makeOpenCodeContext(sessionId, history) {
  return {
    proc: null,
    run: null,
    sessionId: sessionId || null,
    history: Array.isArray(history) ? history : [],
    __opencodeCtx: true,
  };
}
function opencodeContextList() {
  const list = Array.from(opencodeContexts.values());
  if (agentRuntime.opencode && !list.includes(agentRuntime.opencode)) list.push(agentRuntime.opencode);
  return list;
}
function anyOpenCodeRunning() {
  for (const ctx of opencodeContextList()) {
    if (ctx && (ctx.proc || ctx.run)) return true;
  }
  return false;
}
const codexContexts = new Set();
function makeCodexContext(sessionId, history) {
  const ctx = { proc: null, sessionId: sessionId || null, history: Array.isArray(history) ? history : [], __codexCtx: true };
  codexContexts.add(ctx);
  return ctx;
}
function codexContextList() {
  const list = Array.from(codexContexts);
  if (agentRuntime.codex && !list.includes(agentRuntime.codex)) list.push(agentRuntime.codex);
  return list;
}
function findCodexContext(id) {
  for (const ctx of codexContextList()) if (ctx && ctx.sessionId === id) return ctx;
  return null;
}
function anyCodexRunning() {
  for (const ctx of codexContextList()) if (ctx && ctx.proc) return true;
  return false;
}
function pruneCodexContexts() {
  for (const ctx of Array.from(codexContexts)) {
    if (ctx !== agentRuntime.codex && !ctx.proc) codexContexts.delete(ctx);
  }
}
// 通用会话存档：任何经由 agent-web 运行的外部智能体会话都会写到这里，
// 保证以后新接入的智能体即使没有专门的历史读取器，也能出现在历史会话列表中。
const HISTORY_ARCHIVE_DIR = (function () {
  const explicit = envVar("HISTORY_DIR");
  if (explicit) return explicit;
  const fresh = path.join(path.dirname(STATE_FILE), ".agent-web-history");
  const legacy = path.join(path.dirname(STATE_FILE), ".pi-web-history");
  if (!fs.existsSync(fresh) && fs.existsSync(legacy)) return legacy;
  return fresh;
})();
function archiveSafeName(s) {
  return String(s || "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 160);
}
function archiveExternalSession(agentId, rt) {
  if (!agentId || !rt || !rt.sessionId || !Array.isArray(rt.history) || !rt.history.length) return;
  let firstUser = "";
  for (const m of rt.history) {
    if (m && m.role === "user") {
      firstUser = piContentPlainText(m.content);
      break;
    }
  }
  const rec = {
    agent: agentId,
    id: rt.sessionId,
    cwd: CWD,
    firstUser,
    updatedAt: Date.now(),
    messages: rt.history,
  };
  const dir = path.join(HISTORY_ARCHIVE_DIR, archiveSafeName(agentId));
  const file = path.join(dir, archiveSafeName(rt.sessionId) + ".json");
  fsp
    .mkdir(dir, { recursive: true })
    .then(() => fsp.writeFile(file + ".tmp", JSON.stringify(rec)))
    .then(() => fsp.rename(file + ".tmp", file))
    .catch(() => {});
}
async function readArchivedSessions(withMessages) {
  const out = [];
  let agents = [];
  try {
    agents = await fsp.readdir(HISTORY_ARCHIVE_DIR, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const a of agents) {
    if (!a.isDirectory()) continue;
    let files = [];
    try {
      files = await fsp.readdir(path.join(HISTORY_ARCHIVE_DIR, a.name));
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      try {
        const rec = JSON.parse(await fsp.readFile(path.join(HISTORY_ARCHIVE_DIR, a.name, f), "utf8"));
        if (!rec || !rec.agent || !rec.id) continue;
        if (rec.cwd && !piCwdMatches(rec.cwd)) continue;
        if (!withMessages) {
          rec.messageCount = Array.isArray(rec.messages) ? rec.messages.length : 0;
          delete rec.messages;
        }
        out.push(rec);
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}
function restoreExternalState() {
  const saved = savedState && savedState.externalAgents;
  if (!saved || typeof saved !== "object") return;
  for (const id of Object.keys(agentRuntime)) {
    const s = saved[id];
    if (!s || typeof s !== "object") continue;
    const rt = agentRuntime[id];
    if (typeof s.sessionId === "string" && s.sessionId) rt.sessionId = s.sessionId;
    if (Array.isArray(s.history)) rt.history = s.history;
  }
}
function persistExternalState() {
  const externalAgents = {};
  for (const id of Object.keys(agentRuntime)) {
    const rt = agentRuntime[id];
    archiveExternalSession(id, rt);
    externalAgents[id] = {
      sessionId: rt.sessionId || null,
      history: Array.isArray(rt.history) ? rt.history : [],
    };
  }
  persistState({ externalAgents });
}
restoreExternalState();
agentRuntime.opencode.__opencodeCtx = true;
agentRuntime.codex.__codexCtx = true;
codexContexts.add(agentRuntime.codex);
if (agentRuntime.opencode.sessionId) opencodeContexts.set(agentRuntime.opencode.sessionId, agentRuntime.opencode);
let selectedAgent =
  (savedState && typeof savedState.selectedAgent === "string" && savedState.selectedAgent) ||
  envVar("AGENT") ||
  "pi";
if (!AGENT_ORDER.includes(selectedAgent)) selectedAgent = "pi";
const selectedModels = { pi: null, codex: null, opencode: null };
if (savedState && savedState.selectedModels && typeof savedState.selectedModels === "object") {
  for (const id of ["pi", "codex", "opencode"]) {
    const m = savedState.selectedModels[id];
    if (m && typeof m === "object" && typeof m.id === "string" && m.id) {
      selectedModels[id] = { provider: typeof m.provider === "string" ? m.provider : "", id: m.id };
    }
  }
}
const AGENT_CACHE_TTL_MS = 60000;
const agentCache = { at: 0, data: null };
let opencodeV2 = false;

function agentDisplayName(id) {
  return (AGENT_DEFS[id] && AGENT_DEFS[id].name) || id;
}
function isExecutableFile(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
function resolveBin(cmd) {
  const s = String(cmd || "");
  if (!s) return null;
  if (s.includes("/")) {
    const abs = path.resolve(CWD, s);
    return isExecutableFile(abs) ? abs : null;
  }
  const dirs = String(process.env.PATH || "").split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    const p = path.join(dir, s);
    if (isExecutableFile(p)) return p;
  }
  return null;
}
async function readTextSafe(file) {
  try {
    return await fsp.readFile(file, "utf8");
  } catch {
    return "";
  }
}
function execCapture(cmd, args, options = {}) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(cmd, args, { cwd: CWD, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ ok: false, out: "", err: String((err && err.message) || err), error: true });
      return;
    }
    let out = "";
    let err = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      finish({ ok: false, out, err, error: "超时" });
    }, options.timeout || 15000);
    proc.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
    });
    proc.stderr.on("data", (chunk) => {
      err += chunk.toString("utf8");
    });
    proc.on("error", (e) => finish({ ok: false, out, err: err + String((e && e.message) || e), error: true }));
    proc.on("close", (code, signal) => finish({ ok: code === 0, out, err, code, signal }));
  });
}
function addUniqueModel(models, provider, id, label) {
  if (!id) return;
  provider = provider || "";
  if (models.some((m) => m.id === id && m.provider === provider)) return;
  models.push({ id, provider, label: label || id });
}
async function probePiModels(bin) {
  const models = [];
  let defaultModel = null;
  const r = await execCapture(bin, ["--list-models"], { timeout: 15000 });
  if (r.out) {
    for (const line of r.out.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || /^provider\s+/i.test(t)) continue;
      const parts = t.split(/\s+/);
      if (parts.length >= 2) addUniqueModel(models, parts[0], parts[1], parts[1]);
    }
  }
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  let settings = {};
  try {
    settings = JSON.parse(await fsp.readFile(path.join(agentDir, "settings.json"), "utf8"));
  } catch {
    /* ignore */
  }
  if (!models.length) {
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(agentDir, "models.json"), "utf8"));
      const providers = raw.providers || {};
      for (const [pid, p] of Object.entries(providers)) {
        for (const m of (p && p.models) || []) addUniqueModel(models, pid, m.id, m.name || m.id);
      }
    } catch {
      /* ignore */
    }
  }
  if (settings.defaultProvider && settings.defaultModel) {
    defaultModel = { provider: settings.defaultProvider, id: settings.defaultModel };
    addUniqueModel(models, defaultModel.provider, defaultModel.id, defaultModel.id);
  }
  if (!defaultModel && models.length) defaultModel = { provider: models[0].provider, id: models[0].id };
  return { models, defaultModel };
}
function probeCodexAppServerModels(bin, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(bin, ["app-server", "--stdio"], {
        cwd: CWD,
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      resolve({ models: [], defaultModel: null });
      return;
    }
    let buf = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ models: [], defaultModel: null }), timeoutMs);
    proc.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (rec.id === 1 && rec.result) {
          try {
            proc.stdin.write(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method: "model/list", params: {} }) + "\n"
            );
          } catch {
            finish({ models: [], defaultModel: null });
          }
        } else if (rec.id === 2) {
          const models = [];
          let defaultModel = null;
          const list = (rec.result && rec.result.data) || [];
          for (const item of list) {
            if (!item || item.hidden) continue;
            const id = item.model || item.id;
            if (!id) continue;
            addUniqueModel(models, "codex", id, item.displayName || id);
            if (!defaultModel && item.isDefault) defaultModel = { provider: "codex", id };
          }
          if (!defaultModel && models.length) defaultModel = { provider: "codex", id: models[0].id };
          finish({ models, defaultModel });
        }
      }
    });
    proc.on("error", () => finish({ models: [], defaultModel: null }));
    proc.on("close", () => finish({ models: [], defaultModel: null }));
    try {
      proc.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "agent-web", version: "1.0" } },
        }) + "\n"
      );
    } catch {
      finish({ models: [], defaultModel: null });
    }
  });
}
async function probeCodexModels(bin) {
  const dir = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const files = ["config.toml"];
  try {
    for (const f of await fsp.readdir(dir)) {
      if (f.endsWith(".config.toml") && f !== "config.toml") files.push(f);
    }
  } catch {
    /* ignore */
  }
  const models = [];
  let defaultModel = null;
  let defaultProvider = "";
  for (let i = 0; i < files.length; i++) {
    const text = await readTextSafe(path.join(dir, files[i]));
    if (!text) continue;
    const pm = text.match(/^\s*model_provider\s*=\s*"([^"]+)"/m);
    const provider = (pm && pm[1]) || defaultProvider || "codex";
    if (i === 0 && pm) defaultProvider = pm[1];
    const re = /^\s*model\s*=\s*"([^"]+)"/gm;
    let m;
    while ((m = re.exec(text))) {
      const id = m[1];
      addUniqueModel(models, provider, id, id);
      if (i === 0 && !defaultModel) defaultModel = { provider, id };
    }
  }
  if (!models.length && bin) {
    const fallback = await probeCodexAppServerModels(bin);
    for (const m of fallback.models || []) addUniqueModel(models, m.provider, m.id, m.label);
    if (!defaultModel && fallback.defaultModel) defaultModel = fallback.defaultModel;
  }
  if (!defaultModel && models.length) defaultModel = { provider: models[0].provider, id: models[0].id };
  return { models, defaultModel };
}
async function probeOpenCodeModels(bin) {
  const models = [];
  let defaultModel = null;
  try {
    const ver = await execCapture(bin, ["--version"], { timeout: 5000 });
    const vm = String(ver.out || "").trim().match(/v?(\d+)\./);
    if (vm) opencodeV2 = Number(vm[1]) >= 2;
  } catch {
    /* ignore */
  }
  const addModelsFromText = (text) => {
    if (!text) return;
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || /\s/.test(t) || !t.includes("/")) continue;
      addUniqueModel(models, t.split("/")[0], t, t);
    }
  };
  const r = await execCapture(bin, ["models"], { timeout: 15000 });
  addModelsFromText(r.out);
  // OpenCode V2 的 `models` 在后台服务未启动时可能没有输出；
  // 用 --standalone 再探测一次，兼容 V1（会忽略未知参数并报错）。
  if (!models.length) {
    const standalone = await execCapture(bin, ["--standalone", "models"], { timeout: 15000 });
    addModelsFromText(standalone.out);
  }
  const cfgPath = process.env.OPENCODE_CONFIG || path.join(os.homedir(), ".config", "opencode", "opencode.json");
  try {
    const cfg = JSON.parse(await fsp.readFile(cfgPath, "utf8"));
    if (typeof cfg.model === "string" && cfg.model.includes("/")) {
      defaultModel = { provider: cfg.model.split("/")[0], id: cfg.model };
      addUniqueModel(models, defaultModel.provider, defaultModel.id, defaultModel.id);
    }
    if (!models.length) {
      for (const [pid, p] of Object.entries(cfg.provider || {})) {
        for (const name of Object.keys((p && p.models) || {})) {
          addUniqueModel(models, pid, pid + "/" + name, pid + "/" + name);
        }
      }
    }
  } catch {
    /* ignore */
  }
  if (!defaultModel && models.length) defaultModel = { provider: models[0].provider, id: models[0].id };
  return { models, defaultModel };
}
async function detectAgents(force) {
  // 已有探测结果时立即返回，避免切换智能体时被模型探测阻塞；
  // 显式 refresh=1、缓存为空或缓存超过 TTL 时才重新探测。
  // 过期时先用旧缓存立即返回，再在后台刷新，避免阻塞状态轮询。
  if (!force && agentCache.data) {
    if (Date.now() - agentCache.at >= AGENT_CACHE_TTL_MS && !agentCache.probing) {
      detectAgents(true).catch(() => {});
    }
    return agentCache.data;
  }
  if (agentCache.probing) return agentCache.probing;
  const p = (async () => {
    const jobs = [];
    const agents = [];
    for (const id of AGENT_ORDER) {
      const bin = resolveBin(AGENT_DEFS[id].bin());
      if (!bin) continue;
      let probe;
      if (id === "pi") probe = probePiModels(bin);
      else if (id === "codex") probe = probeCodexModels(bin);
      else probe = probeOpenCodeModels(bin);
      jobs.push(
        probe
          .catch(() => ({ models: [], defaultModel: null }))
          .then((result) => {
            agents.push({
              id,
              name: AGENT_DEFS[id].name,
              available: true,
              bin,
              models: result.models || [],
              defaultModel: result.defaultModel || null,
            });
          })
      );
    }
    await Promise.all(jobs);
    agents.sort((a, b) => AGENT_ORDER.indexOf(a.id) - AGENT_ORDER.indexOf(b.id));
    agentCache.data = { agents };
    agentCache.at = Date.now();
    ensureAgentSelection(agentCache.data);
    return agentCache.data;
  })();
  agentCache.probing = p;
  try {
    return await p;
  } finally {
    if (agentCache.probing === p) agentCache.probing = null;
  }
}
function ensureAgentSelection(data) {
  const installed = data.agents.filter((a) => a.available);
  const usable = installed.filter((a) => a.models.length);
  let changed = false;
  // 只要当前选中的智能体程序还在，就不要因为一次模型探测超时/失败而悄悄换掉用户选择。
  if (!installed.some((a) => a.id === selectedAgent)) {
    const next = (usable[0] || installed[0] || { id: "pi" }).id;
    if (selectedAgent !== next) {
      selectedAgent = next;
      changed = true;
    }
  }
  for (const a of usable) {
    if (!selectedModels[a.id]) {
      const dm = a.defaultModel || a.models[0];
      if (dm) {
        selectedModels[a.id] = { provider: dm.provider, id: dm.id };
        changed = true;
      }
    }
  }
  if (changed) persistState({ selectedAgent, selectedModels });
}
function modelEquals(a, b) {
  return !!(a && b && a.id === b.id && (!a.provider || !b.provider || a.provider === b.provider));
}
function resolveAgentModel(agentId, data) {
  const a = data && data.agents && data.agents.find((x) => x.id === agentId);
  if (!a || !a.models.length) return null;
  const candidates = [];
  if (agentId === "pi") candidates.push(bridge.currentModel, selectedModels.pi);
  candidates.push(selectedModels[agentId], a.defaultModel, a.models[0]);
  for (const c of candidates) {
    if (!c || !c.id) continue;
    const found = a.models.find((m) => modelEquals(m, c));
    if (found) return found;
  }
  return a.models[0];
}
async function getAgentsPayload(force) {
  const data = await detectAgents(force);
  ensureAgentSelection(data);
  const currentModel = resolveAgentModel(selectedAgent, data);
  if (currentModel) selectedModels[selectedAgent] = { provider: currentModel.provider, id: currentModel.id };
  return {
    ok: true,
    currentAgent: selectedAgent,
    currentModel,
    agents: data.agents.map((a) => ({
      id: a.id,
      name: a.name,
      available: a.available,
      models: a.models,
      defaultModel: a.defaultModel,
    })),
    workspace: WORKSPACE_REAL,
  };
}
function anyAgentRunning() {
  return !!(anyPiRunning() || anyCodexRunning() || anyOpenCodeRunning());
}
async function setAgentSelection(agentId, modelPayload, opts) {
  const data = await detectAgents(false);
  const a = data.agents.find((x) => x.id === agentId && x.available);
  if (!a) throw httpError(404, "未找到可用的智能体：" + agentId);
  let model = null;
  if (modelPayload && modelPayload.id) {
    model = a.models.find((m) => modelEquals(m, modelPayload));
  }
  if (!model) model = resolveAgentModel(agentId, data) || a.models[0];
  if (!model) throw httpError(400, "该智能体没有可用模型");
  if (anyAgentRunning() && !(opts && opts.allowRunning)) throw httpError(409, "当前智能体正在运行，请先停止或等待完成");
  if (agentId === "pi") {
    if (!modelEquals(bridge.currentModel, model)) {
      const rec = await bridge.send(
        { type: "set_model", provider: model.provider, modelId: model.id },
        12000
      );
      if (!rec || !rec.success) throw httpError(400, "Pi 切换模型失败：" + ((rec && rec.error) || "未知错误"));
    }
    bridge.currentModel = { provider: model.provider, id: model.id };
  }
  selectedAgent = agentId;
  selectedModels[agentId] = { provider: model.provider, id: model.id };
  persistState({ selectedAgent, selectedModels });
  return { agent: selectedAgent, model };
}

function emitAgentRecord(rec) {
  bridge.broadcast({ kind: "pi", record: rec });
}
function emitAgentRecordFor(rt, rec) {
  const owner = rt ? (rt.__opencodeCtx ? "opencode" : rt.__codexCtx ? "codex" : null) : null;
  if (owner && (rt !== agentRuntime[owner] || selectedAgent !== owner)) return;
  emitAgentRecord(rec);
}
function externalResponse(command, success, payload) {
  if (success) return { type: "response", command, success: true, data: payload || {} };
  return { type: "response", command, success: false, error: String(payload || "未知错误") };
}
function externalToolOutput(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function opencodeModelRef(model) {
  const rawId = String((model && model.id) || "");
  let providerID = String((model && model.provider) || "");
  if (!providerID && rawId.includes("/")) providerID = rawId.slice(0, rawId.indexOf("/"));
  let id = rawId;
  if (providerID && id.startsWith(providerID + "/")) id = id.slice(providerID.length + 1);
  return { providerID, id };
}
function opencodeToolOutput(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  const list = Array.isArray(content) ? content : [content];
  return list
    .map((item) => {
      if (!item) return "";
      if (typeof item === "string") return item;
      if (item.type === "text") return item.text || "";
      if (item.type === "file") return "[文件] " + (item.name || item.uri || item.mime || "");
      return "";
    })
    .filter(Boolean)
    .join("\n");
}
async function opencodeResponseError(res) {
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text);
      return (j && (j.message || (j.error && j.error.message))) || text || "HTTP " + res.status;
    } catch {
      return text || "HTTP " + res.status;
    }
  } catch {
    return "HTTP " + res.status;
  }
}
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}
const opencodeServer = {
  proc: null,
  port: 0,
  password: "",
  base: "",
  ready: false,
  starting: null,
  stderr: "",
};
function opencodeServerAuth() {
  return "Basic " + Buffer.from("opencode:" + opencodeServer.password).toString("base64");
}
async function opencodeServerFetch(pathname, options) {
  const opts = Object.assign({}, options || {});
  const headers = Object.assign({}, opts.headers || {}, {
    Authorization: opencodeServerAuth(),
  });
  if (opts.body !== undefined && typeof opts.body !== "string") {
    opts.body = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  opts.headers = headers;
  return fetch(opencodeServer.base + pathname, opts);
}
async function ensureOpenCodeServer() {
  if (opencodeServer.ready && opencodeServer.proc && opencodeServer.proc.exitCode === null) {
    return opencodeServer;
  }
  if (opencodeServer.starting) return opencodeServer.starting;
  opencodeServer.starting = (async () => {
    const bin = resolveBin(AGENT_DEFS.opencode.bin());
    if (!bin) throw new Error("OpenCode 未安装");
    if (opencodeServer.proc) {
      try {
        opencodeServer.proc.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
    opencodeServer.ready = false;
    opencodeServer.proc = null;
    opencodeServer.base = "";
    const port = await getFreePort();
    const password = randomUUID();
    const env = Object.assign({}, process.env, { OPENCODE_SERVER_PASSWORD: password });
    let proc;
    try {
      proc = spawn(
        bin,
        ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
        { cwd: CWD, env, stdio: ["ignore", "pipe", "pipe"] }
      );
    } catch (err) {
      throw new Error("启动 OpenCode 服务失败：" + ((err && err.message) || err));
    }
    opencodeServer.proc = proc;
    opencodeServer.port = port;
    opencodeServer.password = password;
    opencodeServer.base = "http://127.0.0.1:" + port;
    opencodeServer.stderr = "";
    opencodeServer.ready = false;
    proc.stdout.on("data", () => {});
    proc.stderr.on("data", (chunk) => {
      opencodeServer.stderr = (opencodeServer.stderr + chunk.toString("utf8")).slice(-20000);
    });
    proc.on("error", (err) => {
      if (opencodeServer.proc === proc) {
        opencodeServer.stderr += "\n" + ((err && err.message) || err);
        opencodeServer.ready = false;
      }
    });
    proc.on("close", (code, signal) => {
      if (opencodeServer.proc !== proc) return;
      opencodeServer.proc = null;
      opencodeServer.ready = false;
      opencodeServer.base = "";
      for (const rt of opencodeContextList()) {
        if (rt && rt.run && !rt.finalized) {
          rt.errorMessage =
            rt.errorMessage ||
            "OpenCode 服务已退出" + (code != null ? "（退出码 " + code + "）" : signal ? "（" + signal + "）" : "");
          finalizeOpenCodeRun(rt, { stopReason: rt.aborted ? "aborted" : "error", errorMessage: rt.errorMessage });
        }
      }
    });
    const deadline = Date.now() + 25000;
    let lastErr = "";
    while (Date.now() < deadline) {
      if (!opencodeServer.proc || opencodeServer.proc !== proc || proc.exitCode !== null) {
        throw new Error("OpenCode 服务启动失败：" + (opencodeServer.stderr || lastErr || "进程已退出"));
      }
      try {
        const r = await fetch(opencodeServer.base + "/api/info", {
          headers: { Authorization: opencodeServerAuth() },
        });
        if (r.ok) {
          opencodeServer.ready = true;
          return opencodeServer;
        }
        lastErr = "HTTP " + r.status;
      } catch (err) {
        lastErr = (err && err.message) || String(err);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    try {
      proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    throw new Error("OpenCode 服务启动超时：" + (opencodeServer.stderr || lastErr));
  })();
  try {
    return await opencodeServer.starting;
  } catch (err) {
    opencodeServer.ready = false;
    throw err;
  } finally {
    opencodeServer.starting = null;
  }
}
function initExternalRun(rt) {
  rt.buf = "";
  rt.text = "";
  rt.thinkText = "";
  rt.started = false;
  rt.aborted = false;
  rt.finalized = false;
  rt.errorMessage = "";
  rt.stderr = "";
  rt.toolStarted = new Set();
  rt.thinkStarted = false;
  rt.textOrdinal = null;
  rt.thinkOrdinal = null;
  rt.curTextBlock = "";
  rt.curThinkBlock = "";
  rt.pendingTextSep = "";
  rt.pendingThinkSep = "";
  rt.toolNames = new Map();
  rt.toolInputs = new Map();
  rt.toolArgs = new Map();
  rt.toolStartedAt = new Map();
  rt.userPushed = false;
  rt.run = null;
  rt.ensureLive = function () {
    if (rt.started) return;
    rt.started = true;
    emitAgentRecordFor(rt, { type: "message_start", message: { role: "assistant", content: [] } });
    emitAgentRecordFor(rt, {
      type: "message_update",
      assistantMessageEvent: { type: "text_start", contentIndex: 0 },
    });
  };
  rt.appendText = function (delta) {
    if (!delta) return;
    rt.ensureLive();
    rt.text += delta;
    emitAgentRecordFor(rt, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
    });
  };
  rt.appendThinking = function (delta) {
    if (!delta) return;
    rt.ensureLive();
    if (!rt.thinkStarted) {
      rt.thinkStarted = true;
      emitAgentRecordFor(rt, {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_start", contentIndex: 1 },
      });
    }
    rt.thinkText += delta;
    emitAgentRecordFor(rt, {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta },
    });
  };
}
async function startOpenCodeServerPrompt(rt, text, model) {
  rt.__opencodeCtx = true;
  if (rt.sessionId) opencodeContexts.set(rt.sessionId, rt);
  initExternalRun(rt);
  const run = { ac: new AbortController(), reader: null };
  rt.run = run;
  try {
    const srv = await ensureOpenCodeServer();
    if (rt.aborted) {
      finalizeOpenCodeRun(rt, { stopReason: "aborted" });
      return externalResponse("prompt", true, { disposition: "aborted" });
    }
    const ref = opencodeModelRef(model);
    if (rt.sessionId) {
      const r = await opencodeServerFetch(
        "/api/session/" + encodeURIComponent(rt.sessionId) + "/model",
        { method: "POST", body: { model: ref }, signal: run.ac.signal }
      );
      if (r.status === 404) {
        if (rt.sessionId) opencodeContexts.delete(rt.sessionId);
        rt.sessionId = null;
        rt.history = [];
        persistExternalState();
      } else if (!r.ok) {
        throw new Error("OpenCode 切换模型失败：" + (await opencodeResponseError(r)));
      }
    }
    if (!rt.sessionId) {
      const r = await opencodeServerFetch("/api/session", {
        method: "POST",
        body: { model: ref },
        signal: run.ac.signal,
      });
      if (!r.ok) throw new Error("OpenCode 创建会话失败：" + (await opencodeResponseError(r)));
      const j = await r.json();
      const sid = j && j.data && j.data.id;
      if (!sid) throw new Error("OpenCode 创建会话失败：未返回会话 ID");
      rt.sessionId = sid;
      opencodeContexts.set(sid, rt);
      persistExternalState();
    }
    if (rt.aborted) {
      finalizeOpenCodeRun(rt, { stopReason: "aborted" });
      return externalResponse("prompt", true, { disposition: "aborted" });
    }
    const evRes = await fetch(srv.base + "/api/event", {
      headers: { Authorization: opencodeServerAuth(), Accept: "text/event-stream" },
      signal: run.ac.signal,
    });
    if (!evRes.ok || !evRes.body) throw new Error("OpenCode 事件流连接失败：" + evRes.status);
    const reader = evRes.body.getReader();
    run.reader = reader;
    let connectedResolve;
    const connected = new Promise((resolve) => {
      connectedResolve = resolve;
    });
    let buf = "";
    const decoder = new TextDecoder();
    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLines = [];
            for (const line of block.split("\n")) {
              if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
            }
            if (!dataLines.length) continue;
            let ev;
            try {
              ev = JSON.parse(dataLines.join("\n"));
            } catch {
              continue;
            }
            if (ev.type === "server.connected") {
              if (connectedResolve) connectedResolve();
              continue;
            }
            if (!rt.sessionId || !ev.data || ev.data.sessionID !== rt.sessionId) continue;
            handleOpenCodeServerEvent(rt, ev);
            if (rt.finalized) break;
          }
          if (rt.finalized) break;
        }
      } catch (err) {
        if (!rt.finalized && !rt.aborted) {
          rt.errorMessage = "OpenCode 事件流中断：" + ((err && err.message) || err);
          finalizeOpenCodeRun(rt, { stopReason: "error", errorMessage: rt.errorMessage });
        }
      }
      if (!rt.finalized && rt.run === run) {
        rt.errorMessage = rt.errorMessage || "OpenCode 事件流已结束";
        finalizeOpenCodeRun(rt, { stopReason: "error", errorMessage: rt.errorMessage });
      }
    })();
    await Promise.race([connected, new Promise((resolve) => setTimeout(resolve, 1500))]);
    if (rt.aborted || rt.finalized) {
      if (rt.aborted && !rt.finalized) finalizeOpenCodeRun(rt, { stopReason: "aborted" });
      return externalResponse("prompt", true, { disposition: rt.aborted ? "aborted" : "started" });
    }
    rt.history.push({ role: "user", content: [{ type: "text", text }] });
    rt.userPushed = true;
    persistExternalState();
    emitAgentRecordFor(rt, { type: "agent_start" });
    emitAgentRecordFor(rt, {
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text }] },
    });
    const pr = await opencodeServerFetch(
      "/api/session/" + encodeURIComponent(rt.sessionId) + "/prompt",
      { method: "POST", body: { text }, signal: run.ac.signal }
    );
    if (!pr.ok) throw new Error("OpenCode 发送失败：" + (await opencodeResponseError(pr)));
    return externalResponse("prompt", true, { disposition: "started" });
  } catch (err) {
    const msg = (err && err.message) || String(err);
    if (!rt.finalized) {
      rt.errorMessage = msg;
      if (rt.userPushed) {
        finalizeOpenCodeRun(rt, { stopReason: rt.aborted ? "aborted" : "error", errorMessage: msg });
      } else {
        rt.finalized = true;
        rt.run = null;
        try {
          run.ac.abort();
        } catch {
          /* ignore */
        }
      }
    }
    if (rt.aborted) return externalResponse("prompt", true, { disposition: "aborted" });
    return externalResponse("prompt", false, msg);
  }
}
// Codex 流式：通过 `codex app-server --stdio`（JSON-RPC）运行，
// 订阅 item/agentMessage/delta、item/reasoning/*Delta 等增量通知，实现逐字输出。
// `codex exec --json` 只会在每段回复完成时整段输出，因此只作为旧版本 Codex 的兜底。
let codexAppServerUnsupported = false;
function codexToolView(item) {
  const t = item.type;
  if (t === "commandExecution") {
    return { name: "bash", args: { command: Array.isArray(item.command) ? item.command.join(" ") : item.command || "" } };
  }
  if (t === "fileChange") return { name: "edit", args: { changes: item.changes || [] } };
  if (t === "mcpToolCall") return { name: "mcp:" + (item.tool || "call"), args: { server: item.server, tool: item.tool, arguments: item.arguments } };
  if (t === "dynamicToolCall") return { name: String(item.tool || "tool"), args: item.arguments || {} };
  if (t === "webSearch") return { name: "web_search", args: { query: item.query || "" } };
  if (t === "imageView") return { name: "view_image", args: { path: item.path || "" } };
  if (t === "collabAgentToolCall") return { name: "agent:" + (item.tool || "call"), args: { prompt: item.prompt || "" } };
  return null;
}
function codexToolResult(item) {
  if (item.type === "commandExecution") return String(item.aggregatedOutput || "");
  if (item.type === "fileChange") return externalToolOutput(item.changes || []);
  if (item.type === "mcpToolCall") return externalToolOutput(item.result != null ? item.result : item.error);
  if (item.type === "dynamicToolCall") return externalToolOutput(item.contentItems);
  if (item.type === "webSearch") return externalToolOutput(item.results || item.action || "");
  return externalToolOutput(item.result || item.output || "");
}
function startCodexAppServerPrompt(rt, text, model, bin) {
  initExternalRun(rt);
  let proc;
  try {
    proc = spawn(bin, ["app-server", "--stdio"], { cwd: CWD, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  } catch (err) {
    return externalResponse("prompt", false, "启动 Codex 失败：" + ((err && err.message) || err));
  }
  rt.proc = proc;
  rt.codexTurnId = null;
  rt.codexItems = new Map();
  rt.history.push({ role: "user", content: [{ type: "text", text }] });
  persistExternalState();
  emitAgentRecordFor(rt, { type: "agent_start" });
  emitAgentRecordFor(rt, { type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });

  let nextId = 1;
  const pending = new Map();
  let initialized = false;
  const write = (obj) => {
    try {
      proc.stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  };
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      if (!write({ jsonrpc: "2.0", id, method, params })) {
        pending.delete(id);
        resolve({ error: { message: "写入 Codex 失败" } });
      }
    });
  const finish = (code) => {
    if (rt.proc !== proc) return;
    finalizeExternalRun("codex", code, null, rt);
    try {
      proc.stdin.end();
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, 1500).unref();
  };
  const fail = (msg) => {
    rt.errorMessage = rt.errorMessage || msg;
    finish(1);
  };
  const threadParams = {
    cwd: CWD,
    model: model.id,
    approvalPolicy: "never",
    sandbox: "danger-full-access",
  };
  const run = async () => {
    const init = await request("initialize", { clientInfo: { name: "agent-web", version: "1.0" } });
    if (init.error) return fail("Codex 初始化失败：" + (init.error.message || ""));
    initialized = true;
    write({ jsonrpc: "2.0", method: "initialized" });
    let threadId = null;
    if (rt.sessionId) {
      const r = await request("thread/resume", Object.assign({ threadId: rt.sessionId }, threadParams));
      if (!r.error && r.result && r.result.thread) threadId = r.result.thread.id || rt.sessionId;
    }
    if (!threadId) {
      const r = await request("thread/start", threadParams);
      if (r.error || !r.result || !r.result.thread) {
        return fail("Codex 创建会话失败：" + ((r.error && r.error.message) || "未返回会话"));
      }
      threadId = r.result.thread.id;
    }
    if (rt.sessionId !== threadId) {
      rt.sessionId = threadId;
      persistExternalState();
    }
    if (rt.aborted) return finish(0);
    const t = await request("turn/start", {
      threadId,
      input: [{ type: "text", text, text_elements: [] }],
      model: model.id,
    });
    if (t.error) return fail("Codex 发送消息失败：" + (t.error.message || ""));
    if (t.result && t.result.turn && t.result.turn.id) rt.codexTurnId = t.result.turn.id;
  };
  const onTextDelta = (itemId, delta) => {
    if (!delta) return;
    const st = rt.codexItems.get(itemId) || { kind: "text", got: "" };
    if (!st.got && rt.text) delta = "\n\n" + delta;
    st.got += delta;
    rt.codexItems.set(itemId, st);
    rt.appendText(delta);
  };
  const onThinkDelta = (itemId, delta) => {
    if (!delta) return;
    const st = rt.codexItems.get(itemId) || { kind: "think", got: "" };
    if (!st.got && rt.thinkText) delta = "\n\n" + delta;
    st.got += delta;
    rt.codexItems.set(itemId, st);
    rt.appendThinking(delta);
  };
  const onNotification = (method, params) => {
    params = params || {};
    switch (method) {
      case "item/agentMessage/delta":
        return onTextDelta(params.itemId, params.delta);
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return onThinkDelta(params.itemId, params.delta);
      case "item/reasoning/summaryPartAdded": {
        const st = rt.codexItems.get(params.itemId);
        if (st && st.got) {
          st.got += "\n\n";
          rt.appendThinking("\n\n");
        }
        return;
      }
      case "item/started": {
        const item = params.item || {};
        const view = codexToolView(item);
        if (view && !rt.toolStarted.has(item.id)) {
          rt.toolStarted.add(item.id);
          emitAgentRecordFor(rt, { type: "tool_execution_start", toolCallId: item.id, toolName: view.name, args: view.args });
        }
        return;
      }
      case "item/completed": {
        const item = params.item || {};
        if (item.type === "agentMessage") {
          // 不支持增量的提供方：整段补上
          const st = rt.codexItems.get(item.id);
          if (!st && item.text) onTextDelta(item.id, item.text);
          else if (st && item.text && item.text.length > st.got.trimStart().length && item.text.startsWith(st.got.trimStart())) {
            onTextDelta(item.id, item.text.slice(st.got.trimStart().length));
          }
          return;
        }
        if (item.type === "reasoning") {
          const st = rt.codexItems.get(item.id);
          const full = [].concat(item.summary || []).concat(item.content || []).map((x) => (typeof x === "string" ? x : (x && x.text) || "")).filter(Boolean).join("\n\n");
          if (!st && full) onThinkDelta(item.id, full);
          return;
        }
        const view = codexToolView(item);
        if (!view) return;
        if (!rt.toolStarted.has(item.id)) {
          rt.toolStarted.add(item.id);
          emitAgentRecordFor(rt, { type: "tool_execution_start", toolCallId: item.id, toolName: view.name, args: view.args });
        }
        const isErr =
          item.status === "failed" || item.status === "declined" || !!item.error ||
          (typeof item.exitCode === "number" && item.exitCode !== 0) || item.success === false;
        emitAgentRecordFor(rt, {
          type: "tool_execution_end",
          toolCallId: item.id,
          toolName: view.name,
          args: view.args,
          result: codexToolResult(item),
          isError: isErr,
        });
        return;
      }
      case "turn/started":
        if (params.turn && params.turn.id) rt.codexTurnId = params.turn.id;
        return;
      case "error":
        if (params.error && params.error.message && !params.willRetry) rt.errorMessage = params.error.message;
        return;
      case "turn/completed": {
        const turn = params.turn || {};
        if (turn.status === "interrupted") rt.aborted = true;
        if (turn.status === "failed") {
          rt.errorMessage = (turn.error && turn.error.message) || rt.errorMessage || "Codex 回合失败";
          return finish(1);
        }
        return finish(0);
      }
      default:
        return;
    }
  };
  let buf = "";
  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.id != null && !rec.method && pending.has(rec.id)) {
        const resolve = pending.get(rec.id);
        pending.delete(rec.id);
        resolve(rec);
      } else if (rec.id != null && rec.method) {
        // 服务端请求（审批等）：自动同意，避免卡住
        const m = String(rec.method);
        if (/requestApproval$|Approval$/.test(m)) write({ jsonrpc: "2.0", id: rec.id, result: { decision: "accept" } });
        else write({ jsonrpc: "2.0", id: rec.id, error: { code: -32601, message: "agent-web 不支持该请求：" + m } });
      } else if (rec.method) {
        onNotification(rec.method, rec.params);
      }
    }
  });
  proc.stderr.on("data", (chunk) => {
    rt.stderr += chunk.toString("utf8");
    if (rt.stderr.length > 20000) rt.stderr = rt.stderr.slice(-20000);
  });
  proc.on("error", (err) => {
    if (rt.proc === proc) {
      rt.errorMessage = rt.errorMessage || "启动失败：" + ((err && err.message) || err);
      finalizeExternalRun("codex", null, null, rt);
    }
  });
  proc.on("close", (code, signal) => {
    for (const resolve of pending.values()) resolve({ error: { message: "Codex 进程已退出" } });
    pending.clear();
    if (rt.proc !== proc) return;
    if (!initialized && !rt.aborted) {
      // 旧版 Codex 没有 app-server：撤回本次记录，改用 exec 兜底重跑
      codexAppServerUnsupported = true;
      rt.proc = null;
      rt.finalized = true;
      if (rt.history.length && rt.history[rt.history.length - 1].role === "user") rt.history.pop();
      emitAgentRecordFor(rt, { type: "agent_settled" });
      startExternalPrompt("codex", text).catch(() => {});
      return;
    }
    if (!rt.aborted && !rt.errorMessage) rt.errorMessage = "Codex 进程意外退出" + (code != null ? "（退出码 " + code + "）" : "");
    finalizeExternalRun("codex", rt.aborted ? 0 : code || 1, signal, rt);
  });
  run().catch((err) => fail(String((err && err.message) || err)));
  return externalResponse("prompt", true, { disposition: "started" });
}
function startExternalPrompt(agentId, text) {
  return detectAgents(false).then((data) => {
    const rt = agentRuntime[agentId];
    if (!rt) return externalResponse("prompt", false, "不支持的智能体：" + agentId);
    if (rt.proc || rt.run) return externalResponse("prompt", false, "当前智能体正在运行，请等待完成或先停止");
    const model = resolveAgentModel(agentId, data);
    if (!model) return externalResponse("prompt", false, "该智能体没有可用模型");
    const bin = resolveBin(AGENT_DEFS[agentId].bin());
    if (!bin) return externalResponse("prompt", false, agentDisplayName(agentId) + " 未安装");

    if (agentId === "opencode" && opencodeV2) {
      return startOpenCodeServerPrompt(rt, text, model);
    }
    if (agentId === "codex" && !codexAppServerUnsupported) {
      return startCodexAppServerPrompt(rt, text, model, bin);
    }
    initExternalRun(rt);

    let args;
    if (agentId === "codex") {
      if (rt.sessionId) {
        args = [
          "exec", "resume", "--json", "--skip-git-repo-check",
          "--dangerously-bypass-approvals-and-sandbox", "--model", model.id,
          rt.sessionId, "-",
        ];
      } else {
        args = [
          "exec", "--json", "--skip-git-repo-check",
          "--dangerously-bypass-approvals-and-sandbox", "--model", model.id, "-",
        ];
      }
    } else {
      args = ["run", "--format", "json"];
      if (opencodeV2) args.push("--thinking");
      args.push("--model", model.id);
      if (rt.sessionId) args.push("--session", rt.sessionId);
      args.push("--", text);
    }

    let proc;
    try {
      proc = spawn(bin, args, { cwd: CWD, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      return externalResponse("prompt", false, "启动 " + agentDisplayName(agentId) + " 失败：" + ((err && err.message) || err));
    }
    rt.proc = proc;
    rt.history.push({ role: "user", content: [{ type: "text", text }] });
    persistExternalState();
    if (proc.stdin) {
      proc.stdin.on("error", () => {});
      if (agentId === "codex") {
        try {
          proc.stdin.write(text + "\n");
          proc.stdin.end();
        } catch {
          /* ignore */
        }
      } else {
        try {
          proc.stdin.end();
        } catch {
          /* ignore */
        }
      }
    }

    emitAgentRecordFor(rt, { type: "agent_start" });
    emitAgentRecordFor(rt, {
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text }] },
    });

    proc.stdout.on("data", (chunk) => {
      rt.buf += chunk.toString("utf8");
      let idx;
      while ((idx = rt.buf.indexOf("\n")) !== -1) {
        const line = rt.buf.slice(0, idx).trim();
        rt.buf = rt.buf.slice(idx + 1);
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (agentId === "codex") handleCodexEvent(rt, ev);
        else handleOpenCodeEvent(rt, ev);
      }
    });
    proc.stderr.on("data", (chunk) => {
      rt.stderr += chunk.toString("utf8");
      if (rt.stderr.length > 20000) rt.stderr = rt.stderr.slice(-20000);
    });
    proc.on("error", (err) => {
      if (rt.proc === proc) {
        rt.errorMessage = rt.errorMessage || "启动失败：" + ((err && err.message) || err);
        finalizeExternalRun(agentId, null, null, rt);
      }
    });
    proc.on("close", (code, signal) => {
      if (rt.proc === proc) finalizeExternalRun(agentId, code, signal, rt);
    });
    return externalResponse("prompt", true, { disposition: "started" });
  });
}
function handleCodexEvent(rt, ev) {
  if (ev.type === "thread.started" && ev.thread_id) {
    if (rt.sessionId !== ev.thread_id) {
      rt.sessionId = ev.thread_id;
      persistExternalState();
    }
    return;
  }
  if (ev.type === "item.started" || ev.type === "item.completed") {
    const item = ev.item || {};
    if (item.type === "command_execution") {
      const id = item.id || "cmd";
      const args = { command: item.command || "" };
      if (ev.type === "item.started") {
        emitAgentRecordFor(rt, { type: "tool_execution_start", toolCallId: id, toolName: "bash", args });
        rt.toolStarted.add(id);
      } else {
        if (!rt.toolStarted.has(id)) {
          emitAgentRecordFor(rt, { type: "tool_execution_start", toolCallId: id, toolName: "bash", args });
          rt.toolStarted.add(id);
        }
        const isErr = item.status === "failed" || (item.exit_code != null && item.exit_code !== 0);
        emitAgentRecordFor(rt, {
          type: "tool_execution_end",
          toolCallId: id,
          toolName: "bash",
          args,
          result: item.aggregated_output || "",
          isError: isErr,
        });
      }
      return;
    }
    if (item.type === "file_change" && ev.type === "item.completed") {
      const id = item.id || "edit";
      const args = { changes: item.changes || [] };
      emitAgentRecordFor(rt, { type: "tool_execution_start", toolCallId: id, toolName: "edit", args });
      emitAgentRecordFor(rt, {
        type: "tool_execution_end",
        toolCallId: id,
        toolName: "edit",
        args,
        result: JSON.stringify(item.changes || []),
        isError: false,
      });
      return;
    }
    if (item.type === "mcp_tool_call" && ev.type === "item.completed") {
      const id = item.id || "mcp";
      const args = { server: item.server, tool: item.tool, arguments: item.arguments };
      emitAgentRecordFor(rt, { type: "tool_execution_start", toolCallId: id, toolName: "mcp:" + (item.tool || "call"), args });
      emitAgentRecordFor(rt, {
        type: "tool_execution_end",
        toolCallId: id,
        toolName: "mcp:" + (item.tool || "call"),
        args,
        result: externalToolOutput(item.result != null ? item.result : item.error),
        isError: item.status === "failed" || !!item.error,
      });
      return;
    }
    if (item.type === "agent_message" && ev.type === "item.completed") {
      const t = item.text || "";
      if (t) rt.appendText(rt.text ? "\n\n" + t : t);
      return;
    }
    if (item.type === "reasoning" && ev.type === "item.completed") {
      const t = item.text || "";
      if (t) {
        if (!rt.thinkText) {
          rt.ensureLive();
          emitAgentRecordFor(rt, {
            type: "message_update",
            assistantMessageEvent: { type: "thinking_start", contentIndex: 1 },
          });
        }
        rt.thinkText += t;
        emitAgentRecordFor(rt, {
          type: "message_update",
          assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta: t },
        });
      }
      return;
    }
  }
  if (ev.type === "turn.failed") {
    rt.errorMessage = (ev.error && (ev.error.message || ev.error)) || "Codex 回合失败";
  }
}
function handleOpenCodeEvent(rt, ev) {
  if (ev.sessionID && ev.sessionID !== rt.sessionId) {
    rt.sessionId = ev.sessionID;
    persistExternalState();
  }
  if (ev.type === "reasoning" && ev.part) {
    const t = ev.part.text || "";
    if (!t) return;
    if (!rt.thinkText) {
      rt.ensureLive();
      emitAgentRecordFor(rt, {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_start", contentIndex: 1 },
      });
    }
    let delta;
    if (rt.thinkText && t.startsWith(rt.thinkText)) delta = t.slice(rt.thinkText.length);
    else if (rt.thinkText && t === rt.thinkText) delta = "";
    else delta = (rt.thinkText ? "\n" : "") + t;
    if (!delta) return;
    rt.thinkText += delta;
    emitAgentRecordFor(rt, {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta },
    });
    return;
  }
  if (ev.type === "text" && ev.part) {
    const t = ev.part.text || "";
    if (!t) return;
    if (rt.text && t.startsWith(rt.text)) {
      const delta = t.slice(rt.text.length);
      if (delta) rt.appendText(delta);
    } else if (rt.text && t === rt.text) {
      return;
    } else {
      rt.appendText((rt.text ? "\n" : "") + t);
    }
    return;
  }
  if (ev.type === "tool_use" && ev.part) {
    const part = ev.part;
    const st = part.state || {};
    const id = part.id || part.partID || "tool";
    const name = part.tool || "tool";
    const args = st.input || {};
    if (st.status === "completed" || st.status === "error") {
      if (!rt.toolStarted.has(id)) {
        emitAgentRecordFor(rt, { type: "tool_execution_start", toolCallId: id, toolName: name, args });
        rt.toolStarted.add(id);
      }
      emitAgentRecordFor(rt, {
        type: "tool_execution_end",
        toolCallId: id,
        toolName: name,
        args,
        result: externalToolOutput(st.output != null ? st.output : st.error),
        isError: st.status === "error",
      });
    } else if (!rt.toolStarted.has(id)) {
      emitAgentRecordFor(rt, { type: "tool_execution_start", toolCallId: id, toolName: name, args });
      rt.toolStarted.add(id);
    }
    return;
  }
  if (ev.type === "error") {
    const e = ev.error || ev;
    rt.errorMessage = (e && (e.message || (e.data && e.data.message) || e.name)) || "OpenCode 错误";
  }
}
function handleOpenCodeServerEvent(rt, ev) {
  const d = ev.data || {};
  const type = ev.type;
  const beginText = (ordinal) => {
    if (rt.textOrdinal === ordinal) return;
    if (rt.textOrdinal !== null && rt.text) rt.pendingTextSep = "\n\n";
    rt.textOrdinal = ordinal;
    rt.curTextBlock = "";
  };
  const beginThink = (ordinal) => {
    if (rt.thinkOrdinal === ordinal) return;
    if (rt.thinkOrdinal !== null && rt.thinkText) rt.pendingThinkSep = "\n\n";
    rt.thinkOrdinal = ordinal;
    rt.curThinkBlock = "";
  };
  if (type === "session.text.started") {
    beginText(d.ordinal);
    return;
  }
  if (type === "session.text.delta") {
    if (!d.delta) return;
    beginText(d.ordinal);
    let delta = d.delta;
    if (rt.pendingTextSep) {
      delta = rt.pendingTextSep + delta;
      rt.pendingTextSep = "";
    }
    rt.curTextBlock += d.delta;
    rt.appendText(delta);
    return;
  }
  if (type === "session.text.ended") {
    const full = d.text || "";
    if (!full) return;
    beginText(d.ordinal);
    if (!rt.curTextBlock) {
      let delta = full;
      if (rt.pendingTextSep) {
        delta = rt.pendingTextSep + delta;
        rt.pendingTextSep = "";
      }
      rt.curTextBlock = full;
      rt.appendText(delta);
    } else if (full.startsWith(rt.curTextBlock) && full.length > rt.curTextBlock.length) {
      const delta = full.slice(rt.curTextBlock.length);
      rt.curTextBlock = full;
      rt.appendText(delta);
    }
    return;
  }
  if (type === "session.reasoning.started") {
    beginThink(d.ordinal);
    rt.ensureLive();
    if (!rt.thinkStarted) {
      rt.thinkStarted = true;
      emitAgentRecordFor(rt, {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_start", contentIndex: 1 },
      });
    }
    return;
  }
  if (type === "session.reasoning.delta") {
    if (!d.delta) return;
    beginThink(d.ordinal);
    let delta = d.delta;
    if (rt.pendingThinkSep) {
      delta = rt.pendingThinkSep + delta;
      rt.pendingThinkSep = "";
    }
    rt.curThinkBlock += d.delta;
    rt.appendThinking(delta);
    return;
  }
  if (type === "session.reasoning.ended") {
    const full = d.text || "";
    if (!full) return;
    beginThink(d.ordinal);
    if (!rt.curThinkBlock) {
      let delta = full;
      if (rt.pendingThinkSep) {
        delta = rt.pendingThinkSep + delta;
        rt.pendingThinkSep = "";
      }
      rt.curThinkBlock = full;
      rt.appendThinking(delta);
    } else if (full.startsWith(rt.curThinkBlock) && full.length > rt.curThinkBlock.length) {
      const delta = full.slice(rt.curThinkBlock.length);
      rt.curThinkBlock = full;
      rt.appendThinking(delta);
    }
    return;
  }
  const toolId = d.id;
  const toolName = () => rt.toolNames.get(toolId) || "tool";
  if (type === "session.tool.input.started") {
    if (!toolId) return;
    rt.toolNames.set(toolId, d.name || "tool");
    if (!rt.toolStarted.has(toolId)) {
      rt.toolStarted.add(toolId);
      rt.toolStartedAt.set(toolId, Date.now());
    }
    rt.toolArgs.set(toolId, {});
    emitAgentRecordFor(rt, {
      type: "tool_execution_start",
      toolCallId: toolId,
      toolName: toolName(),
      args: {},
    });
    return;
  }
  if (type === "session.tool.input.delta") {
    if (!toolId) return;
    const raw = (rt.toolInputs.get(toolId) || "") + (d.delta || "");
    rt.toolInputs.set(toolId, raw);
    if (!rt.toolStarted.has(toolId)) {
      rt.toolStarted.add(toolId);
      rt.toolStartedAt.set(toolId, Date.now());
    }
    rt.toolArgs.set(toolId, raw);
    emitAgentRecordFor(rt, {
      type: "tool_execution_start",
      toolCallId: toolId,
      toolName: toolName(),
      args: raw,
    });
    return;
  }
  if (type === "session.tool.input.ended") {
    if (!toolId) return;
    const raw = d.text || rt.toolInputs.get(toolId) || "";
    rt.toolInputs.set(toolId, raw);
    let args = raw;
    try {
      args = JSON.parse(raw);
    } catch {
      /* 保留原始字符串，前端仍可显示 */
    }
    if (!rt.toolStarted.has(toolId)) {
      rt.toolStarted.add(toolId);
      rt.toolStartedAt.set(toolId, Date.now());
    }
    rt.toolArgs.set(toolId, args);
    emitAgentRecordFor(rt, {
      type: "tool_execution_start",
      toolCallId: toolId,
      toolName: toolName(),
      args,
    });
    return;
  }
  if (type === "session.tool.called") {
    if (!toolId) return;
    if (!rt.toolStarted.has(toolId)) {
      rt.toolStarted.add(toolId);
      rt.toolStartedAt.set(toolId, Date.now());
    }
    const args = d.input != null ? d.input : rt.toolArgs.get(toolId) || {};
    rt.toolArgs.set(toolId, args);
    emitAgentRecordFor(rt, {
      type: "tool_execution_start",
      toolCallId: toolId,
      toolName: toolName(),
      args,
    });
    return;
  }
  if (type === "session.tool.success" || type === "session.tool.failed") {
    if (!toolId) return;
    if (!rt.toolStarted.has(toolId)) {
      rt.toolStarted.add(toolId);
      rt.toolStartedAt.set(toolId, Date.now());
    }
    const startedAt = rt.toolStartedAt.get(toolId);
    const durationMs = typeof startedAt === "number" ? Date.now() - startedAt : undefined;
    const isError = type === "session.tool.failed";
    let result = opencodeToolOutput(d.content);
    if (isError && !result && d.error) result = d.error.message || JSON.stringify(d.error);
    emitAgentRecordFor(rt, {
      type: "tool_execution_end",
      toolCallId: toolId,
      toolName: toolName(),
      args: rt.toolArgs.has(toolId) ? rt.toolArgs.get(toolId) : undefined,
      result,
      isError,
      durationMs,
    });
    return;
  }
  if (type === "session.execution.succeeded") {
    finalizeOpenCodeRun(rt, { stopReason: "stop" });
    return;
  }
  if (type === "session.execution.failed") {
    const msg = (d.error && (d.error.message || d.error.type)) || "OpenCode 执行失败";
    rt.errorMessage = msg;
    finalizeOpenCodeRun(rt, { stopReason: "error", errorMessage: msg });
    return;
  }
  if (type === "session.execution.interrupted") {
    const reason = d.reason || "";
    if (rt.aborted || reason === "user") {
      finalizeOpenCodeRun(rt, { stopReason: "aborted" });
    } else {
      const msg = "OpenCode 执行被中断" + (reason ? "：" + reason : "");
      rt.errorMessage = msg;
      finalizeOpenCodeRun(rt, { stopReason: "error", errorMessage: msg });
    }
    return;
  }
  if (type === "session.step.failed") {
    const msg = (d.error && (d.error.message || d.error.type)) || "OpenCode 步骤失败";
    rt.errorMessage = msg;
    finalizeOpenCodeRun(rt, { stopReason: "error", errorMessage: msg });
  }
}
function finishExternalRun(agentId, rt, stopReason, errorMessage) {
  if (rt.ensureLive) rt.ensureLive();
  const content = [];
  if (rt.thinkText) content.push({ type: "thinking", thinking: rt.thinkText });
  if (rt.text) content.push({ type: "text", text: rt.text });
  const msg = {
    role: "assistant",
    content,
    stopReason,
  };
  if (errorMessage) msg.errorMessage = errorMessage;
  emitAgentRecordFor(rt, { type: "message_end", message: msg });
  rt.history.push(msg);
  archiveExternalSession(agentId, rt);
  persistExternalState();
  emitAgentRecordFor(rt, { type: "agent_settled" });
}
function finalizeOpenCodeRun(rt, opts) {
  if (!rt || rt.finalized) return;
  rt.finalized = true;
  const run = rt.run;
  rt.run = null;
  if (run) {
    try {
      run.ac.abort();
    } catch {
      /* ignore */
    }
    if (run.reader) {
      try {
        run.reader.cancel();
      } catch {
        /* ignore */
      }
    }
  }
  const stopReason = rt.aborted ? "aborted" : (opts && opts.stopReason) || "stop";
  let errorMessage = "";
  if (stopReason === "error") {
    errorMessage = (opts && opts.errorMessage) || rt.errorMessage || "OpenCode 执行失败";
  }
  finishExternalRun("opencode", rt, stopReason, errorMessage);
}
function finalizeExternalRun(agentId, code, signal, rtArg) {
  const rt = rtArg || agentRuntime[agentId];
  if (!rt || rt.finalized) return;
  rt.finalized = true;
  rt.proc = null;
  let stopReason = "stop";
  let errorMessage = "";
  if (rt.aborted || signal === "SIGTERM" || signal === "SIGINT") {
    stopReason = "aborted";
  } else if (code !== 0) {
    stopReason = "error";
    errorMessage =
      rt.errorMessage ||
      (rt.stderr || "").trim().slice(-800) ||
      agentDisplayName(agentId) + " 退出码 " + code;
  } else if (!rt.text && rt.errorMessage) {
    stopReason = "error";
    errorMessage = rt.errorMessage;
  }
  finishExternalRun(agentId, rt, stopReason, errorMessage);
}
async function abortExternalPrompt(agentId) {
  const rt = agentRuntime[agentId];
  if (rt && rt.run) {
    rt.aborted = true;
    const run = rt.run;
    const sid = rt.sessionId;
    if (agentId === "opencode" && sid && opencodeServer.ready) {
      try {
        await opencodeServerFetch("/api/session/" + encodeURIComponent(sid) + "/interrupt", {
          method: "POST",
          signal: AbortSignal.timeout(3000),
        });
      } catch {
        /* 即使中断请求失败，也继续结束前端流 */
      }
    }
    try {
      run.ac.abort();
    } catch {
      /* ignore */
    }
    finalizeOpenCodeRun(rt, { stopReason: "aborted" });
    return externalResponse("abort", true, { aborted: true });
  }
  if (!rt || !rt.proc) return externalResponse("abort", true, { aborted: false });
  const proc = rt.proc;
  rt.aborted = true;
  try {
    proc.kill("SIGTERM");
  } catch {
    /* ignore */
  }
  setTimeout(() => {
    if (rt.proc === proc) {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }, 2200).unref();
  return externalResponse("abort", true, { aborted: true });
}
function newExternalSession(agentId) {
  const rt = agentRuntime[agentId];
  if (!rt) return externalResponse("new_session", false, "不支持的智能体");
  if (rt.proc || rt.run) return externalResponse("new_session", false, "当前智能体正在运行，请先停止");
  if (agentId === "opencode") {
    if (rt.sessionId) opencodeContexts.delete(rt.sessionId);
    agentRuntime.opencode = makeOpenCodeContext(null, []);
    persistExternalState();
    return externalResponse("new_session", true, { cancelled: false });
  }
  agentRuntime.codex = makeCodexContext(null, []);
  pruneCodexContexts();
  persistExternalState();
  return externalResponse("new_session", true, { cancelled: false });
}
function externalState(agentId, data) {
  const rt = agentRuntime[agentId];
  const model = resolveAgentModel(agentId, data);
  return externalResponse("get_state", true, {
    isStreaming: !!(rt.proc || rt.run),
    model: model ? { provider: model.provider, id: model.id } : null,
    sessionId: rt.sessionId,
    sessionName: agentDisplayName(agentId),
  });
}
function externalMessages(agentId) {
  const rt = agentRuntime[agentId];
  const data = { messages: rt.history };
  if (agentId === "opencode" && rt && rt.run && rt.started) {
    const blocks = [];
    if (rt.text) blocks[0] = { type: "text", text: rt.text };
    if (rt.thinkText) blocks[1] = { type: "thinking", thinking: rt.thinkText };
    if (blocks.length) data.live = { content: blocks };
  }
  return externalResponse("get_messages", true, data);
}
function externalModels(agentId, data) {
  const a = data.agents.find((x) => x.id === agentId);
  return externalResponse("get_available_models", true, {
    models: ((a && a.models) || []).map((m) => ({ id: m.id, provider: m.provider, name: m.label })),
  });
}

/* ------------------------- 历史会话记录 ------------------------- */

function historyShortText(value, max) {
  const s = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.length > max ? s.slice(0, max) + "…" : s;
}
function historyTimeNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const n = Date.parse(String(value || ""));
  return Number.isFinite(n) ? n : 0;
}
function expandHomePath(p) {
  const s = String(p || "");
  if (s === "~") return os.homedir();
  if (s.startsWith("~/")) return path.join(os.homedir(), s.slice(2));
  return s;
}
async function piSessionsRoot() {
  if (process.env.PI_CODING_AGENT_SESSION_DIR) {
    return path.resolve(expandHomePath(process.env.PI_CODING_AGENT_SESSION_DIR));
  }
  const agentDir = process.env.PI_CODING_AGENT_DIR
    ? path.resolve(expandHomePath(process.env.PI_CODING_AGENT_DIR))
    : path.join(os.homedir(), ".pi", "agent");
  try {
    const settings = JSON.parse(await fsp.readFile(path.join(agentDir, "settings.json"), "utf8"));
    if (settings && settings.sessionDir) return path.resolve(expandHomePath(settings.sessionDir));
  } catch {
    /* ignore */
  }
  return path.join(agentDir, "sessions");
}
async function listPiSessionFiles() {
  const root = await piSessionsRoot();
  const out = [];
  async function walk(dir, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 2) await walk(p, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(p);
    }
  }
  await walk(root, 0);
  return out;
}
function piContentPlainText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && b.type === "text" ? b.text || "" : ""))
    .filter(Boolean)
    .join("\n");
}
async function readPiSessionSummary(file) {
  let raw;
  try {
    raw = await fsp.readFile(file, "utf8");
  } catch {
    return null;
  }
  const meta = {
    id: "",
    cwd: "",
    name: "",
    firstUser: "",
    createdAt: 0,
    updatedAt: 0,
    messageCount: 0,
  };
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type === "session") {
      meta.id = rec.id || meta.id;
      meta.cwd = rec.cwd || meta.cwd;
      meta.createdAt = historyTimeNumber(rec.timestamp) || meta.createdAt;
      meta.updatedAt = Math.max(meta.updatedAt, historyTimeNumber(rec.timestamp));
    } else if (rec.type === "session_info" && rec.name) {
      meta.name = String(rec.name);
    } else if (rec.type === "message" && rec.message) {
      const msg = rec.message;
      if (msg.role === "system") continue;
      meta.messageCount++;
      meta.updatedAt = Math.max(
        meta.updatedAt,
        historyTimeNumber(rec.timestamp),
        historyTimeNumber(msg.timestamp)
      );
      if (msg.role === "user" && !meta.firstUser) meta.firstUser = piContentPlainText(msg.content);
    }
  }
  if (!meta.id) {
    const m = path.basename(file).match(/([0-9a-fA-F-]{8,})\.jsonl$/);
    meta.id = m ? m[1] : path.basename(file, ".jsonl");
  }
  try {
    meta.updatedAt = Math.max(meta.updatedAt, (await fsp.stat(file)).mtimeMs);
  } catch {
    /* ignore */
  }
  return { file, meta };
}
function piCwdMatches(cwd) {
  if (!cwd) return false;
  const targets = new Set([path.resolve(CWD), WORKSPACE, WORKSPACE_REAL].filter(Boolean).map((x) => path.resolve(x)));
  try {
    return targets.has(path.resolve(cwd));
  } catch {
    return false;
  }
}
async function listPiHistorySessions() {
  const files = await listPiSessionFiles();
  const sessions = [];
  for (const file of files) {
    const item = await readPiSessionSummary(file);
    if (!item || !piCwdMatches(item.meta.cwd)) continue;
    const meta = item.meta;
    sessions.push({
      agent: "pi",
      id: meta.id,
      title: meta.name || historyShortText(meta.firstUser, 60) || "未命名会话",
      preview: historyShortText(meta.firstUser, 120),
      updatedAt: meta.updatedAt,
      messageCount: meta.messageCount,
      current: selectedAgent === "pi" && meta.id === bridge.sessionId,
    });
  }
  sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return sessions;
}
async function findPiSessionFile(id) {
  if (!id) return null;
  const files = await listPiSessionFiles();
  for (const file of files) {
    if (path.basename(file).includes(id)) return file;
  }
  for (const file of files) {
    try {
      const first = (await fsp.readFile(file, "utf8")).split("\n", 1)[0] || "";
      const rec = JSON.parse(first);
      if (rec && rec.type === "session" && rec.id === id) return file;
    } catch {
      /* ignore */
    }
  }
  return null;
}
function normalizePiHistoryMessage(msg) {
  if (!msg || !msg.role || msg.role === "system") return null;
  if (msg.role === "user") {
    if (typeof msg.content === "string") {
      return { role: "user", content: [{ type: "text", text: msg.content }] };
    }
    return {
      role: "user",
      content: Array.isArray(msg.content)
        ? msg.content.filter((b) => b && b.type === "text").map((b) => ({ type: "text", text: b.text || "" }))
        : [],
    };
  }
  if (msg.role === "assistant") {
    const blocks = [];
    if (typeof msg.content === "string") blocks.push({ type: "text", text: msg.content });
    else if (Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (!b) continue;
        if (b.type === "text") blocks.push({ type: "text", text: b.text || "" });
        else if (b.type === "thinking") blocks.push({ type: "thinking", thinking: b.thinking || b.text || "" });
        else if (b.type === "toolCall") blocks.push({ type: "toolCall", name: b.name || "", arguments: b.arguments || {} });
        else if (b.type === "image") blocks.push(b);
      }
    }
    const out = { role: "assistant", content: blocks };
    if (msg.stopReason) out.stopReason = msg.stopReason;
    if (msg.errorMessage) out.errorMessage = msg.errorMessage;
    return out;
  }
  if (msg.role === "toolResult") {
    return {
      role: "toolResult",
      toolCallId: msg.toolCallId || msg.id || "",
      toolName: msg.toolName || "",
      content: msg.content,
      isError: !!msg.isError,
    };
  }
  if (msg.role === "bashExecution") return msg;
  return { role: msg.role, content: typeof msg.content === "string" ? msg.content : piContentPlainText(msg.content) };
}
async function getPiHistorySession(id) {
  const file = await findPiSessionFile(id);
  if (!file) return null;
  const summary = await readPiSessionSummary(file);
  if (!summary) return null;
  let raw;
  try {
    raw = await fsp.readFile(file, "utf8");
  } catch {
    return null;
  }
  const messages = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type !== "message" || !rec.message) continue;
    const msg = normalizePiHistoryMessage(rec.message);
    if (msg) messages.push(msg);
  }
  const meta = summary.meta;
  return {
    agent: "pi",
    id: meta.id,
    title: meta.name || historyShortText(meta.firstUser, 60) || "未命名会话",
    updatedAt: meta.updatedAt,
    messageCount: messages.length,
    current: selectedAgent === "pi" && meta.id === bridge.sessionId,
    messages,
  };
}

async function listOpenCodeHistorySessions() {
  if (!opencodeV2) {
    try {
      await detectAgents(false);
    } catch {
      /* ignore */
    }
  }
  if (!opencodeV2) return [];
  await ensureOpenCodeServer();
  const res = await opencodeServerFetch("/api/session?limit=100&order=desc");
  if (!res.ok) throw new Error("读取 OpenCode 会话列表失败：" + (await opencodeResponseError(res)));
  const payload = await res.json();
  const all = (payload && (payload.data || payload.sessions)) || [];
  const targets = new Set([path.resolve(CWD), WORKSPACE, WORKSPACE_REAL].filter(Boolean).map((x) => path.resolve(x)));
  const sessions = [];
  for (const s of all) {
    if (!s || !s.id) continue;
    const dir = s.location && s.location.directory;
    if (dir) {
      try {
        if (!targets.has(path.resolve(dir))) continue;
      } catch {
        continue;
      }
    }
    if (s.parentID) continue;
    sessions.push({
      agent: "opencode",
      id: s.id,
      title: s.title || "未命名会话",
      preview: "",
      updatedAt: (s.time && (s.time.updated || s.time.created)) || 0,
      messageCount: 0,
      current: selectedAgent === "opencode" && rt_isCurrent("opencode", s.id),
    });
  }
  sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return sessions;
}
function rt_isCurrent(agentId, id) {
  const rt = agentRuntime[agentId];
  return !!(rt && rt.sessionId && rt.sessionId === id);
}
function normalizeOpenCodeHistoryMessage(msg) {
  if (!msg || !msg.type) return [];
  if (msg.type === "user") {
    return [{ role: "user", content: [{ type: "text", text: msg.text || "" }] }];
  }
  if (msg.type !== "assistant") return [];
  const blocks = [];
  const toolResults = [];
  for (const b of msg.content || []) {
    if (!b) continue;
    if (b.type === "text") blocks.push({ type: "text", text: b.text || "" });
    else if (b.type === "reasoning") blocks.push({ type: "thinking", thinking: b.text || "" });
    else if (b.type === "tool") {
      const st = b.state || {};
      blocks.push({ type: "toolCall", name: b.name || "", arguments: st.input || {} });
      const isErr = st.status === "error";
      let result = "";
      if (st.content) result = opencodeToolOutput(st.content);
      if (isErr && !result) result = (st.error && st.error.message) || "工具调用失败";
      toolResults.push({
        role: "toolResult",
        toolCallId: b.id || "",
        toolName: b.name || "",
        content: [{ type: "text", text: result }],
        isError: isErr,
      });
    }
  }
  const out = [{ role: "assistant", content: blocks }];
  for (const tr of toolResults) out.push(tr);
  if (msg.error && msg.error.message) out[0].errorMessage = msg.error.message;
  return out;
}
async function getOpenCodeHistorySession(id) {
  await ensureOpenCodeServer();
  const infoRes = await opencodeServerFetch("/api/session/" + encodeURIComponent(id));
  let info = null;
  if (infoRes.ok) {
    try {
      const j = await infoRes.json();
      info = j && j.data;
    } catch {
      /* ignore */
    }
  }
  const rows = [];
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams();
    q.set("limit", "200");
    if (cursor) q.set("cursor", cursor);
    else q.set("order", "asc");
    const res = await opencodeServerFetch("/api/session/" + encodeURIComponent(id) + "/message?" + q.toString());
    if (!res.ok) throw new Error("读取 OpenCode 会话记录失败：" + (await opencodeResponseError(res)));
    const payload = await res.json();
    const data = (payload && payload.data) || [];
    rows.push(...data);
    cursor = payload && payload.cursor && payload.cursor.next ? String(payload.cursor.next) : "";
    if (!cursor) break;
  }
  const messages = [];
  for (const row of rows) messages.push(...normalizeOpenCodeHistoryMessage(row));
  let firstUser = "";
  for (const m of messages) {
    if (m.role === "user") {
      firstUser = piContentPlainText(m.content);
      break;
    }
  }
  return {
    agent: "opencode",
    id,
    title: (info && info.title) || historyShortText(firstUser, 60) || "未命名会话",
    updatedAt: (info && info.time && (info.time.updated || info.time.created)) || 0,
    messageCount: messages.length,
    current: selectedAgent === "opencode" && rt_isCurrent("opencode", id),
    messages,
  };
}
function codexSessionsRoot() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
}
async function listCodexSessionFiles() {
  const out = [];
  async function walk(dir, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 4) await walk(p, depth + 1);
      else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) out.push(p);
    }
  }
  await walk(codexSessionsRoot(), 0);
  return out;
}
function codexItemText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && typeof b.text === "string" ? b.text : "")).filter(Boolean).join("\n");
}
async function readCodexSession(file, withMessages) {
  let raw;
  try {
    raw = await fsp.readFile(file, "utf8");
  } catch {
    return null;
  }
  const meta = { id: "", cwd: "", name: "", firstUser: "", updatedAt: 0, messageCount: 0 };
  const messages = [];
  let cur = null;
  const assistant = () => {
    if (!cur) {
      cur = { role: "assistant", content: [] };
      messages.push(cur);
    }
    return cur;
  };
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const pl = rec.payload || {};
    const ts = historyTimeNumber(rec.timestamp);
    if (ts) meta.updatedAt = Math.max(meta.updatedAt, ts);
    if (rec.type === "session_meta") {
      meta.id = meta.id || pl.id || pl.session_id || "";
      meta.cwd = meta.cwd || pl.cwd || "";
      continue;
    }
    if (rec.type === "event_msg" && pl.type === "thread_name_updated" && pl.thread_name) {
      meta.name = String(pl.thread_name);
      continue;
    }
    if (rec.type !== "event_msg" || pl.type !== "item_completed" || !pl.item) continue;
    const it = pl.item;
    if (it.type === "UserMessage") {
      const text = codexItemText(it.content);
      if (!meta.firstUser) meta.firstUser = text;
      meta.messageCount++;
      cur = null;
      if (withMessages) messages.push({ role: "user", content: [{ type: "text", text }] });
      continue;
    }
    if (it.type === "AgentMessage") meta.messageCount++;
    if (!withMessages) continue;
    if (it.type === "AgentMessage") {
      assistant().content.push({ type: "text", text: codexItemText(it.content) });
    } else if (it.type === "Reasoning") {
      const t = (Array.isArray(it.summary_text) ? it.summary_text : []).join("\n\n");
      if (t) assistant().content.push({ type: "thinking", thinking: t });
    } else if (it.type === "CommandExecution") {
      const cmd = Array.isArray(it.command) ? it.command[it.command.length - 1] : String(it.command || "");
      assistant().content.push({ type: "toolCall", name: "bash", arguments: { command: cmd } });
      messages.push({
        role: "toolResult",
        toolCallId: it.id || "",
        toolName: "bash",
        content: [{ type: "text", text: String(it.aggregated_output || "") }],
        isError: it.status === "failed" || (typeof it.exit_code === "number" && it.exit_code !== 0),
      });
      cur = null;
    } else if (it.type && it.type !== "UserMessage") {
      const name = String(it.tool || it.name || it.type);
      assistant().content.push({ type: "toolCall", name, arguments: it.arguments || it.changes || {} });
      const out = it.result || it.output || it.aggregated_output;
      if (out != null) {
        messages.push({
          role: "toolResult",
          toolCallId: it.id || "",
          toolName: name,
          content: [{ type: "text", text: externalToolOutput(out) }],
          isError: it.status === "failed",
        });
        cur = null;
      }
    }
  }
  if (!meta.id) {
    const m = path.basename(file).match(/([0-9a-fA-F]{8}-[0-9a-fA-F-]{27,})\.jsonl$/);
    meta.id = m ? m[1] : path.basename(file, ".jsonl");
  }
  try {
    meta.updatedAt = Math.max(meta.updatedAt, (await fsp.stat(file)).mtimeMs);
  } catch {
    /* ignore */
  }
  return { file, meta, messages };
}
async function listCodexHistorySessions() {
  const files = await listCodexSessionFiles();
  const sessions = [];
  const seen = new Set();
  for (const file of files) {
    const item = await readCodexSession(file, false);
    if (!item || !piCwdMatches(item.meta.cwd) || !item.meta.firstUser) continue;
    const meta = item.meta;
    if (seen.has(meta.id)) continue;
    seen.add(meta.id);
    sessions.push({
      agent: "codex",
      id: meta.id,
      title: meta.name || historyShortText(meta.firstUser, 60) || "未命名会话",
      preview: historyShortText(meta.firstUser, 120),
      updatedAt: meta.updatedAt,
      messageCount: meta.messageCount,
      current: selectedAgent === "codex" && rt_isCurrent("codex", meta.id),
    });
  }
  sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return sessions;
}
async function findCodexSessionFile(id) {
  if (!id) return null;
  const files = await listCodexSessionFiles();
  for (const file of files) if (path.basename(file).includes(id)) return file;
  for (const file of files) {
    const item = await readCodexSession(file, false);
    if (item && item.meta.id === id) return file;
  }
  return null;
}
async function getCodexHistorySession(id) {
  const file = await findCodexSessionFile(id);
  if (!file) return null;
  const item = await readCodexSession(file, true);
  if (!item) return null;
  const meta = item.meta;
  return {
    agent: "codex",
    id: meta.id,
    title: meta.name || historyShortText(meta.firstUser, 60) || "未命名会话",
    updatedAt: meta.updatedAt,
    messageCount: item.messages.length,
    current: selectedAgent === "codex" && rt_isCurrent("codex", meta.id),
    messages: item.messages,
  };
}
async function switchPiHistory(id) {
  if (selectedAgent === "pi" && bridge.sessionId === id) return;
  const file = await findPiSessionFile(id);
  if (!file) throw httpError(404, "未找到该会话");
  const oldBridge = bridge;
  bridge = piBridgeForSession(id);
  try {
    if (selectedAgent !== "pi") await setAgentSelection("pi", null, { allowRunning: true });
    const st = await bridge.send({ type: "get_state" }, 15000);
    if (!st || !st.success) {
      throw httpError(500, "读取 Pi 会话状态失败：" + ((st && st.error) || "未知错误"));
    }
    if (bridge.sessionId !== id) throw httpError(500, "Pi 会话切换未生效");
  } catch (err) {
    bridge = oldBridge;
    throw err;
  }
}
async function switchOpenCodeHistory(id) {
  let ctx = opencodeContexts.get(id);
  if (!ctx) {
    const session = await getOpenCodeHistorySession(id);
    if (!session) throw httpError(404, "未找到该会话");
    ctx = makeOpenCodeContext(id, session.messages || []);
    opencodeContexts.set(id, ctx);
  }
  if (selectedAgent !== "opencode") await setAgentSelection("opencode", null, { allowRunning: true });
  ctx.sessionId = id;
  agentRuntime.opencode = ctx;
  persistExternalState();
}
async function switchCodexHistory(id) {
  let ctx = findCodexContext(id);
  if (!ctx) {
    const session = await getCodexHistorySession(id);
    if (!session) throw httpError(404, "未找到该会话");
    ctx = makeCodexContext(id, session.messages || []);
  }
  if (selectedAgent !== "codex") await setAgentSelection("codex", null, { allowRunning: true });
  agentRuntime.codex = ctx;
  pruneCodexContexts();
  persistExternalState();
}
// 历史会话提供者注册表：接入新智能体时在这里登记 list/get/switchTo 即可。
// 没有登记专门读取器的智能体，会自动使用 agent-web 的通用会话存档。
const HISTORY_PROVIDERS = {
  pi: { list: listPiHistorySessions, get: getPiHistorySession, switchTo: switchPiHistory },
  opencode: { list: listOpenCodeHistorySessions, get: getOpenCodeHistorySession, switchTo: switchOpenCodeHistory },
  codex: { list: listCodexHistorySessions, get: getCodexHistorySession, switchTo: switchCodexHistory },
};
function archivedSessionView(rec) {
  return {
    agent: rec.agent,
    id: rec.id,
    title: rec.title || historyShortText(rec.firstUser, 60) || "未命名会话",
    preview: historyShortText(rec.firstUser, 120),
    updatedAt: rec.updatedAt || 0,
    messageCount: rec.messageCount || (Array.isArray(rec.messages) ? rec.messages.length : 0),
    current: selectedAgent === rec.agent && rt_isCurrent(rec.agent, rec.id),
  };
}
async function listHistorySessions() {
  const warnings = [];
  const ids = Object.keys(HISTORY_PROVIDERS);
  const results = await Promise.all(
    ids.map((id) =>
      HISTORY_PROVIDERS[id].list().catch((err) => {
        warnings.push(agentDisplayName(id) + " 会话列表：" + ((err && err.message) || err));
        return [];
      })
    )
  );
  const sessions = [];
  const seen = new Set();
  for (const list of results) {
    for (const s of list || []) {
      const key = s.agent + "|" + s.id;
      if (seen.has(key)) continue;
      seen.add(key);
      sessions.push(s);
    }
  }
  // 通用存档兜底：补上专门读取器没覆盖到的会话（包括以后新接入的智能体）。
  try {
    for (const rec of await readArchivedSessions(false)) {
      const key = rec.agent + "|" + rec.id;
      if (seen.has(key)) continue;
      seen.add(key);
      sessions.push(archivedSessionView(rec));
    }
  } catch (err) {
    warnings.push("会话存档：" + ((err && err.message) || err));
  }
  sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { sessions, warnings };
}
async function getArchivedSession(agentId, id) {
  for (const rec of await readArchivedSessions(true)) {
    if (rec.agent === agentId && rec.id === id) {
      return Object.assign(archivedSessionView(rec), { messages: rec.messages || [] });
    }
  }
  return null;
}
async function getHistorySession(agentId, id) {
  if (!agentId) agentId = /^ses_/.test(id) ? "opencode" : "pi";
  const p = HISTORY_PROVIDERS[agentId];
  if (p) {
    const s = await p.get(id);
    if (s) return s;
  }
  return getArchivedSession(agentId, id);
}

async function switchHistorySession(agentId, id) {
  if (!id) throw httpError(400, "缺少会话 ID");
  const p = HISTORY_PROVIDERS[agentId];
  if (p) {
    let nativeOk = true;
    if (agentId !== "pi" && !(await p.get(id).catch(() => null))) nativeOk = false;
    if (nativeOk || agentId === "pi") {
      await p.switchTo(id);
      return { ok: true, agent: agentId, id, currentAgent: selectedAgent };
    }
  }
  // 通用切换：适用于只有存档、没有专门读取器的智能体。
  const rt = agentRuntime[agentId];
  if (!rt) throw httpError(400, "不支持的智能体：" + agentId);
  const session = await getArchivedSession(agentId, id);
  if (!session) throw httpError(404, "未找到该会话");
  if (rt.proc || rt.run) throw httpError(409, agentDisplayName(agentId) + " 正在运行，请等待完成后再切换");
  if (selectedAgent !== agentId) await setAgentSelection(agentId, null, { allowRunning: true });
  rt.sessionId = id;
  rt.history = session.messages || [];
  persistExternalState();
  return { ok: true, agent: agentId, id, currentAgent: selectedAgent };
}

async function handleExternalCommand(agentId, body) {
  switch (body.type) {
    case "prompt":
      return await startExternalPrompt(agentId, String(body.message || ""));
    case "abort":
      return abortExternalPrompt(agentId);
    case "new_session":
      return newExternalSession(agentId);
    case "get_state": {
      const data = await detectAgents(false);
      return externalState(agentId, data);
    }
    case "get_messages":
      return externalMessages(agentId);
    case "get_available_models": {
      const data = await detectAgents(false);
      return externalModels(agentId, data);
    }
    case "extension_ui_response":
      return externalResponse("extension_ui_response", true, {});
    default:
      return externalResponse(body.type, false, "当前智能体不支持命令：" + body.type);
  }
}

/* ------------------------- HTTP 服务 ------------------------- */

function authOk(req, url) {
  if (!TOKEN) return true;
  const q = url.searchParams.get("token");
  const h = req.headers.authorization || "";
  const x = req.headers["x-agent-web-token"] || req.headers["x-pi-token"];
  return q === TOKEN || h === "Bearer " + TOKEN || x === TOKEN;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 25 * 1024 * 1024) throw new Error("请求体过大");
    chunks.push(chunk);
  }
  if (!size) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    if (path.startsWith("/api/") && path !== "/api/events") {
      const t0 = Date.now();
      res.on("finish", () => {
        console.log(new Date().toISOString() + " " + req.method + " " + path + " " + res.statusCode + " " + (Date.now() - t0) + "ms");
      });
    }

    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(PAGE);
      return;
    }

    if (req.method === "GET" && path === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && path === "/api/events") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 2000\n\n");
      res.write("data: " + JSON.stringify({ kind: "status", alive: bridge.alive, pid: bridge.proc ? bridge.proc.pid : null }) + "\n\n");
      bridge.subscribe(res);
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(hb);
        bridge.unsubscribe(res);
        console.log(new Date().toISOString() + " SSE closed, subscribers=" + bridge.subscribers.size);
      };
      const hb = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          cleanup();
          return;
        }
        try {
          res.write('data: {"kind":"ping"}\n\n');
        } catch {
          cleanup();
        }
      }, 20000);
      req.on("close", cleanup);
      res.on("error", cleanup);
      return;
    }

    if (req.method === "GET" && path === "/api/status") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      return sendJson(res, 200, {
        ok: true,
        alive: bridge.alive,
        pid: bridge.proc ? bridge.proc.pid : null,
        cwd: CWD,
        workspace: WORKSPACE_REAL,
        sessionId: bridge.sessionId,
        subscribers: bridge.subscribers.size,
        agent: selectedAgent,
      });
    }

    if (req.method === "GET" && path === "/api/agents") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      return sendJson(res, 200, await getAgentsPayload(url.searchParams.get("refresh") === "1"));
    }

    if (req.method === "GET" && path === "/api/history/sessions") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      try {
        const data = await listHistorySessions();
        return sendJson(res, 200, { ok: true, sessions: data.sessions, warnings: data.warnings });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
      }
    }

    if (req.method === "GET" && path === "/api/history/session") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      const agentId = url.searchParams.get("agent") || "";
      const id = url.searchParams.get("id") || "";
      if (!id) return sendJson(res, 400, { ok: false, error: "缺少会话 ID" });
      try {
        const session = await getHistorySession(agentId, id);
        if (!session) return sendJson(res, 404, { ok: false, error: "未找到该会话" });
        return sendJson(res, 200, { ok: true, session });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
      }
    }

    if (req.method === "POST" && path === "/api/history/switch") {
      if (!authOk(req, url)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: "无效请求体: " + err.message });
      }
      const agentId = body && typeof body.agent === "string" ? body.agent : "";
      const id = body && typeof body.id === "string" ? body.id : "";
      if (!id) return sendJson(res, 400, { ok: false, error: "缺少会话 ID" });
      try {
        const result = await switchHistorySession(agentId, id);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, (err && err.status) || 500, {
          ok: false,
          error: String((err && err.message) || err),
        });
      }
    }

    if (req.method === "POST" && path === "/api/agent") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: "无效请求体: " + err.message });
      }
      if (!body || typeof body !== "object" || !body.agent) {
        return sendJson(res, 400, { error: "缺少 agent 字段" });
      }
      const picked = await setAgentSelection(String(body.agent), body.model || null);
      return sendJson(res, 200, {
        ok: true,
        currentAgent: selectedAgent,
        currentModel: picked.model,
      });
    }

    if (req.method === "POST" && path === "/api/command") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: "无效请求体: " + err.message });
      }
      if (!body || typeof body !== "object" || typeof body.type !== "string") {
        return sendJson(res, 400, { error: "缺少 type 字段" });
      }
      if (selectedAgent !== "pi") {
        return sendJson(res, 200, await handleExternalCommand(selectedAgent, body));
      }
      if (body.type === "extension_ui_response") {
        const ok = bridge.sendNoWait(body);
        return sendJson(res, 200, ok ? { ok: true } : { ok: false, error: "pi 未运行" });
      }
      const timeout = body.type === "abort" ? 180000 : 60000;
      const rec = await bridge.send(body, timeout);
      return sendJson(res, 200, rec);
    }

    if (req.method === "GET" && path === "/api/files") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      const rel = url.searchParams.get("path") || "";
      return sendJson(res, 200, await listWorkspace(rel));
    }

    if (req.method === "GET" && path === "/api/file") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      const rel = url.searchParams.get("path") || "";
      return sendJson(res, 200, await readWorkspaceFile(rel));
    }

    if (req.method === "GET" && path === "/api/file/raw") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      const rel = url.searchParams.get("path") || "";
      const real = await resolveExisting(rel);
      const st = await fsp.stat(real);
      if (!st.isFile()) throw httpError(400, "不是普通文件");
      if (st.size > 20 * 1024 * 1024) throw httpError(413, "文件过大");
      const name = real.slice(real.lastIndexOf("/") + 1);
      const download = url.searchParams.get("download") === "1";
      const data = await fsp.readFile(real);
      res.writeHead(200, {
        "Content-Type": mimeForFile(name),
        "Content-Length": data.length,
        "Content-Disposition": (download ? "attachment; " : "inline; ") + "filename*=UTF-8''" + encodeURIComponent(name),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      });
      res.end(data);
      return;
    }

    if (req.method === "POST" && path === "/api/file") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: "无效请求体: " + err.message });
      }
      return sendJson(res, 200, await writeWorkspaceFile(body || {}));
    }

    if (req.method === "POST" && path === "/api/files/mkdir") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: "无效请求体: " + err.message });
      }
      return sendJson(res, 200, await mkdirWorkspace(body || {}));
    }

    if (req.method === "POST" && path === "/api/files/delete") {
      if (!authOk(req, url)) return sendJson(res, 401, { error: "unauthorized" });
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: "无效请求体: " + err.message });
      }
      return sendJson(res, 200, await deleteWorkspacePath(body || {}));
    }

    if (req.method === "GET" && (path === "/preview" || path.startsWith("/preview/"))) {
      let rest = path.slice("/preview".length);
      if (TOKEN) {
        const match = rest.match(/^\/([^/]+)(\/.*)?$/);
        let key = "";
        if (match) {
          try {
            key = decodeURIComponent(match[1]);
          } catch {
            key = "";
          }
        }
        if (match && key === TOKEN) {
          rest = match[2] || "";
        } else if (!previewCookieOk(req)) {
          return sendJson(res, 401, { error: "unauthorized" });
        }
      }
      let rel;
      try {
        rel = decodeURIComponent(rest.replace(/^\/+/, ""));
      } catch {
        throw httpError(400, "非法路径");
      }
      return await servePreviewFile(req, res, rel);
    }

    // 预览页使用根路径资源（/style.css 等）时，回退到工作区根目录查找。
    if (
      req.method === "GET" &&
      path !== "/" &&
      path !== "/index.html" &&
      path !== "/favicon.ico" &&
      !path.startsWith("/api/") &&
      !path.startsWith("/preview") &&
      (!TOKEN || previewCookieOk(req))
    ) {
      let rel;
      try {
        rel = decodeURIComponent(path.slice(1));
      } catch {
        rel = "";
      }
      if (rel) {
        try {
          const real = await resolveExisting(rel);
          const st = await fsp.stat(real);
          if (st.isFile()) return await servePreviewFile(req, res, rel);
        } catch {
          /* 回退路径不存在时继续返回 404 */
        }
      }
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  } catch (err) {
    try {
      return sendJson(res, (err && err.status) || 500, { error: String((err && err.message) || err) });
    } catch {
      /* ignore */
    }
  }
});

/* ------------------------- 内嵌单页 ------------------------- */

const PAGE = String.raw`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="theme-color" content="#0b1220">
<title>智能体网页控制台</title>
<style>
:root{
  --bg:#0b1220; --panel:#111a2b; --panel2:#16223a; --line:#223149;
  --txt:#e6edf7; --sub:#8a98ad; --accent:#5b9dff; --accent2:#8b6cff;
  --ok:#34d399; --danger:#ff6b7a; --radius:14px;
  --font: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
}
@media (prefers-color-scheme: light){
  :root{ --bg:#f4f7fb; --panel:#ffffff; --panel2:#eef2f8; --line:#dbe3ef; --txt:#0f1b2d; --sub:#5d6b82; --accent:#2f6fed; --accent2:#6d4de0; }
}
*{box-sizing:border-box}
[hidden]{display:none !important}
html,body{margin:0;padding:0;height:100%}
body{background:var(--bg);color:var(--txt);font-family:var(--font);-webkit-font-smoothing:antialiased}
#app{max-width:1440px;margin:0 auto;height:100vh;height:100dvh;display:flex;flex-direction:column;background:var(--bg)}
#body{flex:1;min-height:0;display:flex}
#chatCol{flex:1;min-width:0;display:flex;flex-direction:column}
header{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border-bottom:1px solid var(--line);background:var(--panel);position:sticky;top:0;z-index:10;padding-top:calc(10px + env(safe-area-inset-top))}
.brand{display:flex;align-items:center;gap:10px;min-width:0}
.logo{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;font-weight:800;font-size:1.1rem;flex-shrink:0}
.brand b{display:block;font-size:.95rem;line-height:1.2}
.brand small{display:block;color:var(--sub);font-size:.7rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:180px}
.hd-right{display:flex;align-items:center;gap:8px;flex-shrink:0}
.dot{width:10px;height:10px;border-radius:50%;background:#6b7686;flex-shrink:0}
.dot.on{background:var(--ok);box-shadow:0 0 8px var(--ok)}
.dot.busy{background:var(--accent);box-shadow:0 0 8px var(--accent);animation:pulse 1s infinite}
@keyframes pulse{50%{opacity:.4}}
#agent{max-width:120px}
#model{max-width:190px}
select{background:var(--panel2);color:var(--txt);border:1px solid var(--line);border-radius:10px;padding:7px 8px;font-size:.82rem;max-width:130px}
button{font-family:inherit;cursor:pointer;border:0;border-radius:10px;font-size:.86rem;padding:8px 12px;transition:.2s}
button.ghost{background:var(--panel2);color:var(--txt);border:1px solid var(--line)}
button.ghost:hover{border-color:var(--accent)}
button.primary{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;font-weight:600}
button.danger{background:var(--danger);color:#fff;font-weight:600}
button:disabled{opacity:.5;cursor:default}
#chat{flex:1;min-height:0;overflow-y:auto;padding:16px 14px 8px;overscroll-behavior:contain}
.empty{color:var(--sub);text-align:center;padding:48px 16px;font-size:.88rem;line-height:1.9}
.empty b{color:var(--txt);font-size:1.05rem}
#messages{display:flex;flex-direction:column;gap:12px}
.msg{display:flex;max-width:100%}
.msg.user{justify-content:flex-end}
.bubble{padding:10px 13px;border-radius:var(--radius);line-height:1.65;font-size:.93rem;max-width:88%;overflow-wrap:anywhere;word-break:break-word}
.msg.assistant .bubble{max-width:min(100%,780px);width:100%}
.user-bubble{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;border-bottom-right-radius:4px;white-space:pre-wrap}
.ai-bubble{background:var(--panel);border:1px solid var(--line);border-bottom-left-radius:4px}
.ai-bubble .text + .text{margin-top:8px}
.muted{color:var(--sub)}
.msg-img{max-width:100%;border-radius:10px;display:block;margin-top:6px}
.code{background:var(--panel2);border:1px solid var(--line);border-radius:10px;padding:10px 12px;overflow-x:auto;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.8rem;line-height:1.55;margin:8px 0;white-space:pre;color:var(--txt)}
code{font-family:ui-monospace,Menlo,Consolas,monospace;background:var(--panel2);padding:1px 5px;border-radius:5px;font-size:.85em}
.code code{background:none;padding:0}
.think{margin:8px 0;border:1px dashed var(--line);border-radius:10px;padding:6px 10px;color:var(--sub);font-size:.85rem}
.think summary{cursor:pointer;user-select:none}
.think-body{white-space:pre-wrap;margin-top:6px;line-height:1.6}
.toolcall{margin:8px 0;border:1px solid var(--line);border-radius:10px;padding:6px 10px;font-size:.85rem}
.toolcard{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:8px 12px;font-size:.86rem}
.toolcard summary{display:flex;justify-content:space-between;gap:10px;cursor:pointer;list-style:none;align-items:center}
.toolcard summary::-webkit-details-marker{display:none}
.toolcard .tname{font-weight:600}
.toolcard .tstate{color:var(--sub);font-size:.75rem;flex-shrink:0}
.toolcard.error{border-color:var(--danger)}
.toolcard.error .tstate{color:var(--danger)}
.toolcard pre{max-height:260px;overflow:auto}
.toolcard .targs{margin:6px 0}
.err{color:var(--danger);font-size:.85rem;margin-top:6px}
footer{border-top:1px solid var(--line);background:var(--panel);padding:10px 12px;padding-bottom:calc(10px + env(safe-area-inset-bottom))}
.input-row{display:flex;gap:8px;align-items:flex-end}
#input{flex:1;resize:none;background:var(--panel2);border:1px solid var(--line);border-radius:12px;color:var(--txt);padding:10px 12px;font-size:.95rem;font-family:inherit;line-height:1.5;max-height:160px;outline:none;min-width:0}
#input:focus{border-color:var(--accent)}
.hint{color:var(--sub);font-size:.75rem;margin-bottom:6px}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:18px;z-index:100}
.modal[hidden]{display:none}
.dialog{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:18px;width:100%;max-width:420px;box-shadow:0 20px 60px rgba(0,0,0,.4)}
.dialog h3{margin:0 0 8px;font-size:1rem}
.dialog p{margin:0 0 14px;color:var(--sub);font-size:.88rem;white-space:pre-wrap;overflow-wrap:anywhere}
.dialog .opts{display:flex;flex-direction:column;gap:8px;margin-bottom:12px}
.dialog .opts button{text-align:left}
.dialog textarea,.dialog input{width:100%;background:var(--panel2);border:1px solid var(--line);border-radius:10px;color:var(--txt);padding:10px;font-family:inherit;font-size:.9rem;margin-bottom:12px}
.dialog textarea{min-height:110px;resize:vertical}
.dialog .row{display:flex;gap:8px;justify-content:flex-end}
.hist-modal{position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:14px;z-index:170}
.hist-dialog{background:var(--panel);border:1px solid var(--line);border-radius:16px;width:100%;max-width:980px;height:min(84vh,780px);display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.4)}
.hist-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px;border-bottom:1px solid var(--line);flex-shrink:0}
.hist-head b{font-size:.95rem}
.hist-tip{flex:1;color:var(--sub);font-size:.72rem;margin-left:6px}
.hist-body{flex:1;min-height:0;display:flex}
.hist-list{width:310px;flex-shrink:0;border-right:1px solid var(--line);overflow-y:auto;padding:6px}
.hist-detail{flex:1;min-width:0;overflow-y:auto;padding:12px 14px}
.hist-empty,.hist-detail-empty{color:var(--sub);font-size:.82rem;text-align:center;padding:26px 12px;line-height:1.7}
.hist-warning{color:#fbbf24;font-size:.72rem;padding:4px 6px 8px;line-height:1.5}
.hist-row{display:block;width:100%;text-align:left;background:none;color:var(--txt);border:1px solid transparent;border-radius:10px;padding:8px 10px;margin-bottom:4px}
.hist-row:hover{background:var(--panel2)}
.hist-row.active{background:color-mix(in srgb,var(--accent) 16%,transparent);border-color:var(--accent)}
.hist-title{font-size:.84rem;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}
.hist-title:hover{color:var(--accent);text-decoration:underline}
.hist-meta{font-size:.68rem;color:var(--sub);margin-top:3px;display:flex;gap:5px;align-items:center;flex-wrap:wrap}
.hist-badge{color:var(--accent);border:1px solid var(--line);border-radius:5px;padding:0 4px;line-height:1.4}
.hist-current{color:var(--ok)}
.hist-preview{font-size:.72rem;color:var(--sub);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hist-detail-head{border-bottom:1px solid var(--line);padding-bottom:8px;margin-bottom:10px}
.hist-detail-title{font-size:.95rem;font-weight:600;overflow-wrap:anywhere}
.hist-detail-meta{font-size:.72rem;color:var(--sub);margin-top:3px}
.hist-msg{margin:0 0 10px}
.hist-msg .bubble{max-width:100%}
#toast{position:fixed;left:50%;bottom:90px;transform:translateX(-50%);background:#1f2937;color:#fff;padding:9px 16px;border-radius:99px;font-size:.85rem;z-index:200;max-width:86vw;text-align:center;box-shadow:0 8px 24px rgba(0,0,0,.35)}
#toast[hidden]{display:none}
#toast.error{background:#b91c1c}
#toast.ok{background:#047857}

/* ---------- 工作区文件面板 ---------- */
#filePane{width:340px;flex-shrink:0;border-left:1px solid var(--line);background:var(--panel);display:flex;flex-direction:column;min-height:0}
#app.files-collapsed #filePane{display:none}
.fp-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:8px 10px;border-bottom:1px solid var(--line);flex-shrink:0}
.fp-head b{font-size:.82rem;color:var(--sub);font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fp-actions{display:flex;gap:2px;flex-shrink:0}
.icon-btn{background:transparent;color:var(--sub);padding:5px 7px;border-radius:8px;font-size:.9rem;line-height:1}
.icon-btn:hover{background:var(--panel2);color:var(--txt)}
.fp-crumb{padding:6px 10px;font-size:.74rem;color:var(--sub);border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:2px;align-items:center;overflow-wrap:anywhere;flex-shrink:0}
.fp-crumb button{background:none;color:var(--accent);padding:1px 3px;font-size:.74rem;border-radius:5px}
.fp-crumb button:hover{background:var(--panel2)}
.fp-crumb .sep{color:var(--sub)}
.fp-list{flex:0 1 38%;min-height:90px;max-height:38%;overflow-y:auto;padding:4px 0;border-bottom:1px solid var(--line)}
.fp-row{display:flex;align-items:center;gap:7px;padding:6px 10px;font-size:.82rem;cursor:pointer;color:var(--txt);border:0;background:none;width:100%;text-align:left;border-radius:0}
.fp-row:hover{background:var(--panel2)}
.fp-row.active{background:color-mix(in srgb,var(--accent) 16%,transparent);color:var(--accent)}
.fp-row .ficon{flex-shrink:0;width:18px;text-align:center}
.fp-row .fname{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fp-row .fsize{color:var(--sub);font-size:.68rem;flex-shrink:0}
.fp-row .fp-run{flex-shrink:0;font-size:.66rem;line-height:1;padding:3px 6px;border-radius:6px;border:1px solid var(--line);background:var(--panel2);color:var(--accent)}
.fp-row .fp-run:hover{border-color:var(--accent);color:var(--accent)}
.fp-empty{color:var(--sub);font-size:.8rem;text-align:center;padding:18px 10px;line-height:1.7}
.fp-editor{flex:1;min-height:0;display:flex;flex-direction:column}
#fpEditorInner{flex:1;min-height:0;display:flex;flex-direction:column}
.fp-filebar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 10px;border-bottom:1px solid var(--line);flex-shrink:0}
.fp-filename{font-size:.78rem;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 80px;min-width:0}
.fp-dirty{font-size:.68rem;color:#fbbf24;flex-shrink:0}
.fp-file-actions{display:flex;gap:4px;flex-wrap:wrap;flex-shrink:0}
.tiny{padding:4px 8px;font-size:.72rem;border-radius:7px;background:var(--panel2);color:var(--txt);border:1px solid var(--line)}
.tiny.primary{background:linear-gradient(135deg,var(--accent),var(--accent2));border-color:transparent;color:#fff;font-weight:600}
.tiny:disabled{opacity:.45;cursor:default}
.tiny.danger-outline{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 45%,var(--line))}
.fp-meta{padding:4px 10px;font-size:.7rem;color:var(--sub);border-bottom:1px solid var(--line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex-shrink:0}
#fpText{flex:1;width:100%;min-height:120px;resize:none;background:var(--bg);color:var(--txt);border:0;outline:none;padding:10px 12px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.8rem;line-height:1.6;tab-size:2;white-space:pre;overflow:auto}
.fp-markdown{flex:1;min-height:0;overflow:auto;padding:10px 12px;font-size:.84rem;line-height:1.65;overflow-wrap:anywhere}
.fp-markdown pre.code{font-size:.74rem}
.fp-image{flex:1;min-height:0;overflow:auto;display:flex;align-items:center;justify-content:center;padding:10px;background:#080d16}
.fp-image img{max-width:100%;max-height:100%;border-radius:8px;object-fit:contain}
.fp-binary{flex:1;padding:20px 14px;color:var(--sub);font-size:.82rem;line-height:1.8;text-align:center;overflow:auto}
.fp-binary a{color:var(--accent)}
.fp-web{flex:1;width:100%;min-height:240px;border:0;background:#fff;display:block}
.fp-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:140}
.offline{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap;padding:7px 10px;background:#7f1d1d;color:#fff;font-size:.78rem;flex-shrink:0;z-index:250}
.offline button{background:rgba(255,255,255,.18);color:#fff;padding:4px 10px;font-size:.74rem;border-radius:7px;flex-shrink:0}
@media (max-width:700px){
  .hist-dialog{height:92vh;max-height:92vh}
  .hist-body{flex-direction:column}
  .hist-list{width:auto;max-height:36%;border-right:0;border-bottom:1px solid var(--line)}
  .hist-detail{flex:1}
}
@media (max-width:560px){
  .brand small{display:none}
  select{max-width:104px}
  #agent{max-width:78px}
  #model{max-width:112px}
  .hd-right{gap:4px}
  .hd-right button{padding:7px 9px}
  #chat{padding:12px 10px 6px}
  .bubble{max-width:94%}
  button{padding:8px 10px}
}
@media (max-width:860px){
  .brand > div:last-child{display:none}
  select{max-width:96px}
  #agent{max-width:80px}
  #model{max-width:120px}
  .hd-right{gap:4px}
  .hd-right button{padding:8px 9px}
  #filePane{position:fixed;top:0;right:0;bottom:0;width:min(92vw,380px);z-index:150;transform:translateX(100%);transition:transform .25s ease;box-shadow:-12px 0 40px rgba(0,0,0,.35);padding-top:env(safe-area-inset-top)}
  #filePane.open{transform:translateX(0)}
  #filePane .fp-list{flex-basis:34%;max-height:34%}
}
@media (max-width:400px){
  .brand{display:none}
  #agent{max-width:64px}
  #model{max-width:100px}
  .hd-right button{padding:7px 8px}
}
</style>
</head>
<body>
<div id="app">
  <header>
    <div class="brand">
      <div class="logo">AI</div>
      <div><b>智能体控制台</b><small id="sub">连接中…</small></div>
    </div>
    <div class="hd-right">
      <button id="historyBtn" class="ghost" title="历史会话记录">历史</button>
      <span id="dot" class="dot" title="连接状态"></span>
      <select id="agent" title="选择智能体"></select>
      <select id="model" title="选择大模型"></select>
      <button id="newBtn" class="ghost" title="新建会话">新会话</button>
      <button id="filesBtn" class="ghost" title="显示/隐藏工作区文件">文件</button>
    </div>
  </header>
  <div id="offline" class="offline" hidden>
    <span>⚠ 实时连接已断开，正在自动重连；仍可尝试发送消息和操作文件</span>
    <button id="offlineReload" type="button">刷新重连</button>
  </div>
  <div id="body">
    <section id="chatCol">
      <main id="chat">
        <div id="empty" class="empty"><b>智能体网页控制台</b><br>顶部选择智能体与模型，开始实时对话<br>支持 Pi / Codex / OpenCode<br>右侧可浏览、编辑和预览当前工作区文件</div>
        <div id="messages"></div>
      </main>
      <footer>
        <div id="queueHint" class="hint" hidden></div>
        <div class="input-row">
          <textarea id="input" rows="1" placeholder="给 Pi 发消息…（Enter 发送，Shift+Enter 换行）"></textarea>
          <button id="send" class="primary">发送</button>
          <button id="stop" class="danger" hidden>停止</button>
        </div>
      </footer>
    </section>
    <aside id="filePane" aria-label="工作区文件">
      <div class="fp-head">
        <b>工作区文件</b>
        <div class="fp-actions">
          <button id="fpRefresh" class="icon-btn" title="刷新">⟳</button>
          <button id="fpNewFile" class="icon-btn" title="新建文件">＋</button>
          <button id="fpNewDir" class="icon-btn" title="新建文件夹">📁</button>
          <button id="fpUpload" class="icon-btn" title="上传文件">⬆</button>
          <button id="fpClose" class="icon-btn" title="收起">×</button>
        </div>
        <input type="file" id="fpUploadInput" hidden>
      </div>
      <div id="fpCrumb" class="fp-crumb"></div>
      <div id="fpList" class="fp-list"></div>
      <div class="fp-editor">
        <div id="fpEmpty" class="fp-empty">选择一个文件查看 / 编辑</div>
        <div id="fpEditorInner" hidden>
          <div class="fp-filebar">
            <span id="fpFileName" class="fp-filename"></span>
            <span id="fpDirty" class="fp-dirty" hidden>● 未保存</span>
            <div class="fp-file-actions">
              <button id="fpRunBtn" class="tiny" hidden title="在当前区域预览网页">运行预览</button>
              <button id="fpBrowserBtn" class="tiny" hidden title="在浏览器新窗口打开预览">浏览器打开</button>
              <button id="fpPreviewBtn" class="tiny" hidden>预览</button>
              <button id="fpReload" class="tiny" title="从磁盘重新加载">重载</button>
              <button id="fpSave" class="tiny primary" disabled>保存</button>
              <button id="fpDelete" class="tiny danger-outline">删除</button>
            </div>
          </div>
          <div id="fpMeta" class="fp-meta"></div>
          <textarea id="fpText" spellcheck="false" wrap="off" hidden></textarea>
          <div id="fpMarkdown" class="fp-markdown" hidden></div>
          <div id="fpImageWrap" class="fp-image" hidden><img id="fpImage" alt=""></div>
          <div id="fpBinary" class="fp-binary" hidden></div>
          <iframe id="fpWeb" class="fp-web" hidden title="网页预览"
            sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"></iframe>
        </div>
      </div>
    </aside>
  </div>
</div>
<div id="fpBackdrop" class="fp-backdrop" hidden></div>
<div id="modal" class="modal" hidden><div class="dialog" id="dialog"></div></div>
<div id="histModal" class="hist-modal" hidden>
  <div class="hist-dialog" role="dialog" aria-modal="true" aria-label="历史会话记录">
    <div class="hist-head">
      <b>历史会话记录</b>
      <span class="hist-tip">点击标题切换会话 · 点击条目查看记录</span>
      <button id="histClose" class="ghost" type="button">关闭</button>
    </div>
    <div class="hist-body">
      <div id="histList" class="hist-list"><div class="hist-empty">加载中…</div></div>
      <div id="histDetail" class="hist-detail"><div class="hist-detail-empty">选择左侧一条会话查看记录</div></div>
    </div>
  </div>
</div>
<div id="toast" hidden></div>
<script>
"use strict";
var $ = function (s) { return document.querySelector(s); };
var TOKEN = new URLSearchParams(location.search).get("token") || sessionStorage.getItem("pi_token") || "";
if (TOKEN) sessionStorage.setItem("pi_token", TOKEN);

function apiUrl(path) {
  if (!TOKEN) return path;
  return path + (path.indexOf("?") >= 0 ? "&" : "?") + "token=" + encodeURIComponent(TOKEN);
}
async function rpc(cmd) {
  var res;
  try {
    res = await fetch(apiUrl("/api/command"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cmd)
    });
  } catch (e) {
    throw new Error("无法连接 B 端服务：" + (e.message || e));
  }
  if (res.status === 401) throw new Error("需要访问令牌（AGENT_WEB_TOKEN）");
  return res.json();
}

var esc = function (s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
};
function md(text) {
  var blocks = [];
  var s = esc(text == null ? "" : text);
  s = s.replace(/\x60{3}([a-zA-Z0-9_+-]*)\n?([\s\S]*?)\x60{3}/g, function (m, lang, code) {
    blocks.push('<pre class="code"><code>' + code.replace(/\n$/, "") + "</code></pre>");
    return "\x00" + (blocks.length - 1) + "\x00";
  });
  s = s.replace(/\x60([^\x60\n]+)\x60/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\n/g, "<br>");
  s = s.replace(/\x00(\d+)\x00/g, function (m, i) { return blocks[Number(i)]; });
  return s;
}

var messagesEl = $("#messages");
var chatEl = $("#chat");
var toolCards = new Map();
var live = null;
var isRunning = false;
var netOn = false;
var autoFollow = true;

function showEmpty() { $("#empty").hidden = false; }
function hideEmpty() { $("#empty").hidden = true; }
function atBottom() {
  return chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 80;
}
chatEl.addEventListener("scroll", function () {
  autoFollow = atBottom();
}, { passive: true });
function scrollDown(force) {
  if (force) autoFollow = true;
  if (autoFollow || atBottom()) {
    chatEl.scrollTop = chatEl.scrollHeight;
    autoFollow = true;
  }
}
function el(tag, cls) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

function resultText(res) {
  if (res == null) return "";
  if (typeof res === "string") return res;
  var c = Array.isArray(res) ? res : (res.content !== undefined ? res.content : res);
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.map(function (x) {
      if (x && x.type === "text") return x.text;
      if (x && x.type === "image") return "[图片]";
      return "";
    }).filter(Boolean).join("\n");
  }
  return "";
}
function fmtArgs(a) {
  try { return typeof a === "string" ? a : JSON.stringify(a, null, 2); } catch (e) { return String(a); }
}

function contentBlocks(content) {
  if (typeof content === "string") return esc(content);
  if (!Array.isArray(content)) return "";
  var out = "";
  for (var i = 0; i < content.length; i++) {
    var b = content[i];
    if (!b) continue;
    if (b.type === "text") out += md(b.text);
    else if (b.type === "image") out += '<img class="msg-img" alt="image" src="data:' + esc(b.mimeType || "image/png") + ";base64," + b.data + '">';
  }
  return out;
}
function toolCallHtml(b) {
  var argText = fmtArgs(b.arguments == null ? "" : b.arguments);
  return '<details class="toolcall"><summary>🔧 ' + esc(b.name || "tool") + '</summary><pre class="code">' + esc(argText) + "</pre></details>";
}
function assistantHtml(msg) {
  var out = "";
  var parts = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content || "") }];
  for (var i = 0; i < parts.length; i++) {
    var b = parts[i];
    if (!b) continue;
    if (b.type === "text") out += '<div class="text">' + md(b.text) + "</div>";
    else if (b.type === "thinking") out += '<details class="think"><summary>思考过程</summary><div class="think-body">' + esc(b.thinking || "") + "</div></details>";
    else if (b.type === "toolCall") out += toolCallHtml(b);
    else if (b.type === "image") out += '<img class="msg-img" alt="image" src="data:' + esc(b.mimeType || "image/png") + ";base64," + b.data + '">';
  }
  if (msg.errorMessage) out += '<div class="err">' + esc(msg.errorMessage) + "</div>";
  else if (msg.stopReason === "aborted") out += '<div class="muted">（已中止）</div>';
  return out || '<div class="text muted">…</div>';
}

function renderMessage(msg) {
  if (!msg || !msg.role) return;
  if (msg.role === "system") return;
  hideEmpty();
  if (msg.role === "toolResult") {
    toolCard(msg.toolCallId, msg.toolName, null, resultText(msg.content), msg.isError ? "失败" : "完成", !!msg.isError);
    return;
  }
  var row = el("div", "msg " + msg.role);
  if (msg.role === "user") {
    row.innerHTML = '<div class="bubble user-bubble">' + contentBlocks(msg.content) + "</div>";
  } else if (msg.role === "assistant") {
    row.innerHTML = '<div class="bubble ai-bubble">' + assistantHtml(msg) + "</div>";
  } else if (msg.role === "bashExecution") {
    var head = "💻 " + esc(msg.command || "");
    var out = (msg.output || "") + (msg.cancelled ? "\n[已取消]" : "") + (msg.exitCode !== undefined && msg.exitCode !== null && msg.exitCode !== 0 ? "\n[退出码 " + msg.exitCode + "]" : "");
    row.innerHTML = '<div class="bubble ai-bubble"><details class="toolcard"><summary><span class="tname">' + head + '</span><span class="tstate">bash</span></summary><pre class="code">' + esc(out) + "</pre></details></div>";
  } else {
    row.innerHTML = '<div class="bubble ai-bubble">' + (typeof msg.content === "string" ? esc(msg.content) : contentBlocks(msg.content)) + "</div>";
  }
  messagesEl.appendChild(row);
  scrollDown();
}

function toolCard(id, name, args, output, state, isError, durationMs) {
  if (!id) return;
  var st = toolCards.get(id);
  if (!st) {
    hideEmpty();
    var d = document.createElement("details");
    d.className = "toolcard";
    d.open = true;
    d.innerHTML = '<summary><span class="tname"></span><span class="tstate"></span></summary><pre class="targs code"></pre><pre class="tpre code"></pre>';
    st = { el: d, out: "" };
    toolCards.set(id, st);
    messagesEl.appendChild(d);
  }
  if (name) st.el.querySelector(".tname").textContent = "🔧 " + name;
  if (args !== null && args !== undefined) st.el.querySelector(".targs").textContent = fmtArgs(args);
  if (output !== null && output !== undefined) {
    st.out = output;
    st.el.querySelector(".tpre").textContent = output;
  }
  var pre = st.el.querySelector(".tpre");
  pre.hidden = !st.out;
  var stateEl = st.el.querySelector(".tstate");
  if (isError) st.el.classList.add("error");
  if (state) {
    var label = state;
    if (state === "完成" && typeof durationMs === "number") label = "完成 · " + (durationMs / 1000).toFixed(1) + "s";
    stateEl.textContent = label;
  }
  scrollDown();
}

function cloneBlock(b) {
  if (!b) return null;
  if (b.type === "text") return { type: "text", text: b.text || "" };
  if (b.type === "thinking") return { type: "thinking", thinking: b.thinking || "" };
  if (b.type === "toolCall") return { type: "toolCall", name: b.name || "", args: b.arguments || {}, raw: "" };
  return b;
}
function beginLive(msg) {
  hideEmpty();
  if (live) { live.row.remove(); live = null; }
  var row = el("div", "msg assistant");
  var bubble = el("div", "bubble ai-bubble");
  row.appendChild(bubble);
  messagesEl.appendChild(row);
  live = { row: row, bubble: bubble, blocks: new Map() };
  if (Array.isArray(msg.content)) {
    msg.content.forEach(function (b, i) { live.blocks.set(i, cloneBlock(b)); });
  }
  paintLive();
  scrollDown();
}
function updateLive(e) {
  if (!live) beginLive({ role: "assistant", content: [] });
  var ci = typeof e.contentIndex === "number" ? e.contentIndex : 0;
  var b = live.blocks.get(ci);
  switch (e.type) {
    case "text_start": live.blocks.set(ci, { type: "text", text: "" }); break;
    case "text_delta":
      if (!b || b.type !== "text") { b = { type: "text", text: "" }; live.blocks.set(ci, b); }
      b.text += e.delta || "";
      break;
    case "text_end": live.blocks.set(ci, { type: "text", text: e.content || (b && b.text) || "" }); break;
    case "thinking_start": live.blocks.set(ci, { type: "thinking", thinking: "" }); break;
    case "thinking_delta":
      if (!b || b.type !== "thinking") { b = { type: "thinking", thinking: "" }; live.blocks.set(ci, b); }
      b.thinking += e.delta || "";
      break;
    case "thinking_end": live.blocks.set(ci, { type: "thinking", thinking: e.content || (b && b.thinking) || "" }); break;
    case "toolcall_start": live.blocks.set(ci, { type: "toolCall", name: e.toolName || "", args: {}, raw: "" }); break;
    case "toolcall_delta":
      if (!b || b.type !== "toolCall") { b = { type: "toolCall", name: e.toolName || "", args: {}, raw: "" }; live.blocks.set(ci, b); }
      b.raw = (b.raw || "") + (e.delta || "");
      break;
    case "toolcall_end":
      live.blocks.set(ci, {
        type: "toolCall",
        name: (e.toolCall && e.toolCall.name) || (b && b.name) || "",
        args: (e.toolCall && e.toolCall.arguments) || {},
        raw: b ? b.raw : ""
      });
      break;
    default: break;
  }
  paintLive();
  scrollDown();
}
function paintLive() {
  if (!live) return;
  var out = "";
  var keys = Array.from(live.blocks.keys()).sort(function (a, b) { return a - b; });
  for (var i = 0; i < keys.length; i++) {
    var b = live.blocks.get(keys[i]);
    if (!b) continue;
    if (b.type === "text") out += '<div class="text">' + (b.text ? md(b.text) : '<span class="muted">…</span>') + "</div>";
    else if (b.type === "thinking") out += '<details class="think" open><summary>思考中…</summary><div class="think-body">' + esc(b.thinking) + "</div></details>";
    else if (b.type === "toolCall") {
      var a = b.raw || "";
      if (!a && b.args && Object.keys(b.args).length) a = fmtArgs(b.args);
      out += '<div class="toolcall"><div>🔧 ' + esc(b.name || "tool") + '</div><pre class="code">' + esc(a || "…") + "</pre></div>";
    }
  }
  if (!out) out = '<div class="text muted">…</div>';
  live.bubble.innerHTML = out;
}

function updateDot() {
  var d = $("#dot");
  d.className = "dot" + (netOn ? " on" : "") + (isRunning ? " busy" : "");
}
function setNet(v) {
  netOn = !!v;
  updateDot();
  var off = $("#offline");
  if (off) off.hidden = netOn;
}
function setRunning(r) {
  isRunning = !!r;
  $("#stop").hidden = !isRunning;
  updateDot();
  if (!isRunning) { $("#queueHint").hidden = true; $("#queueHint").textContent = ""; }
}
function toast(text, kind) {
  var t = $("#toast");
  t.textContent = text;
  t.className = kind === "error" ? "error" : (kind === "ok" ? "ok" : "");
  t.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(function () { t.hidden = true; }, 3200);
}

/* ---------- 历史会话记录 ---------- */
var histSeq = 0;
var histActiveKey = "";
function histAgentName(id) {
  if (id === "pi") return "Pi";
  if (id === "opencode") return "OpenCode";
  if (id === "codex") return "Codex";
  var a = typeof findAgent === "function" ? findAgent(id) : null;
  return (a && a.name) || id || "其他";
}
function histDateText(t) {
  var n = typeof t === "number" ? t : Date.parse(String(t || ""));
  if (!n) return "";
  try { return new Date(n).toLocaleString(); } catch (e) { return ""; }
}
function histMessageHtml(m) {
  if (!m || !m.role) return "";
  if (m.role === "user") {
    return '<div class="msg user hist-msg"><div class="bubble user-bubble">' + contentBlocks(m.content) + "</div></div>";
  }
  if (m.role === "assistant") {
    return '<div class="msg assistant hist-msg"><div class="bubble ai-bubble">' + assistantHtml(m) + "</div></div>";
  }
  if (m.role === "toolResult") {
    return '<details class="toolcard hist-msg"><summary><span class="tname">🔧 ' + esc(m.toolName || "tool") +
      '</span><span class="tstate">' + (m.isError ? "失败" : "完成") + '</span></summary><pre class="code">' +
      esc(resultText(m.content)) + "</pre></details>";
  }
  if (m.role === "bashExecution") {
    return '<details class="toolcard hist-msg"><summary><span class="tname">💻 ' + esc(m.command || "") +
      '</span><span class="tstate">bash</span></summary><pre class="code">' + esc(m.output || "") + "</pre></details>";
  }
  return '<div class="msg assistant hist-msg"><div class="bubble ai-bubble">' +
    esc(typeof m.content === "string" ? m.content : "") + "</div></div>";
}
function histMessagesHtml(list) {
  if (!list || !list.length) return '<div class="hist-detail-empty">该会话没有可显示的消息</div>';
  var out = "";
  for (var i = 0; i < list.length; i++) out += histMessageHtml(list[i]);
  return out;
}
function histRenderList(data) {
  var list = $("#histList");
  var sessions = (data && data.sessions) || [];
  var html = "";
  if (data && data.warnings && data.warnings.length) {
    html += '<div class="hist-warning">' + esc(data.warnings.join("；")) + "</div>";
  }
  if (!sessions.length) {
    html += '<div class="hist-empty">暂无历史会话</div>';
    list.innerHTML = html;
    return;
  }
  for (var i = 0; i < sessions.length; i++) {
    var s = sessions[i];
    var key = s.agent + "|" + s.id;
    html += '<button type="button" class="hist-row' + (key === histActiveKey ? " active" : "") +
      '" data-agent="' + esc(s.agent) + '" data-id="' + esc(s.id) + '" data-key="' + esc(key) + '">' +
      '<div class="hist-title" title="点击切换到该会话">' + esc(s.title || "未命名会话") + "</div>" +
      '<div class="hist-meta"><span class="hist-badge">' + esc(histAgentName(s.agent)) + "</span>" +
      (s.updatedAt ? "<span>" + esc(histDateText(s.updatedAt)) + "</span>" : "") +
      (s.messageCount ? "<span>" + esc(s.messageCount) + " 条</span>" : "") +
      (s.current ? '<span class="hist-current">当前</span>' : "") + "</div>" +
      (s.preview ? '<div class="hist-preview">' + esc(s.preview) + "</div>" : "") +
      "</button>";
  }
  list.innerHTML = html;
}
async function histLoad(agent, id) {
  histActiveKey = agent + "|" + id;
  var rows = document.querySelectorAll("#histList .hist-row");
  for (var i = 0; i < rows.length; i++) {
    rows[i].classList.toggle("active", rows[i].getAttribute("data-key") === histActiveKey);
  }
  var detail = $("#histDetail");
  detail.innerHTML = '<div class="hist-detail-empty">加载中…</div>';
  var seq = ++histSeq;
  try {
    var data = await fpApi("/api/history/session?agent=" + encodeURIComponent(agent) + "&id=" + encodeURIComponent(id), { timeoutMs: 60000 });
    if (seq !== histSeq) return;
    var s = (data && data.session) || {};
    var msgs = s.messages || [];
    detail.innerHTML = '<div class="hist-detail-head"><div class="hist-detail-title">' + esc(s.title || "未命名会话") +
      '</div><div class="hist-detail-meta">' + esc(histAgentName(s.agent)) + " · " + esc(histDateText(s.updatedAt)) +
      " · " + msgs.length + " 条消息" + (s.current ? " · 当前会话" : "") + "</div></div>" + histMessagesHtml(msgs);
    detail.scrollTop = 0;
  } catch (e) {
    if (seq !== histSeq) return;
    detail.innerHTML = '<div class="hist-detail-empty">读取失败：' + esc(String(e.message || e)) + "</div>";
  }
}
async function histSwitch(agent, id) {
  histSeq++;
  histClose();
  toast("正在切换会话…", "info");
  try {
    var data = await fpApi("/api/history/switch", {
      method: "POST",
      body: JSON.stringify({ agent: agent, id: id }),
      timeoutMs: 180000
    });
    if (!data || !data.ok) throw new Error((data && data.error) || "切换失败");
  } catch (e) {
    toast("切换失败：" + String(e.message || e), "error");
    return;
  }
  try {
    await resync();
    toast("已切换到该会话", "ok");
  } catch (e) {
    toast("已切换，但刷新显示失败：" + String(e.message || e), "error");
  }
}
async function histOpen() {
  $("#histModal").hidden = false;
  histActiveKey = "";
  $("#histList").innerHTML = '<div class="hist-empty">加载中…</div>';
  $("#histDetail").innerHTML = '<div class="hist-detail-empty">选择左侧一条会话查看记录</div>';
  var seq = ++histSeq;
  try {
    var data = await fpApi("/api/history/sessions", { timeoutMs: 60000 });
    if (seq !== histSeq) return;
    histRenderList(data || {});
  } catch (e) {
    if (seq !== histSeq) return;
    $("#histList").innerHTML = '<div class="hist-empty">读取失败：' + esc(String(e.message || e)) + "</div>";
  }
}
function histClose() { $("#histModal").hidden = true; }
$("#historyBtn").addEventListener("click", histOpen);
$("#histClose").addEventListener("click", histClose);
$("#histModal").addEventListener("click", function (ev) { if (ev.target === $("#histModal")) histClose(); });
document.addEventListener("keydown", function (ev) {
  if (ev.key === "Escape" && !$("#histModal").hidden) histClose();
});
$("#histList").addEventListener("click", function (ev) {
  var row = null;
  var title = null;
  var n = ev.target;
  while (n && n !== this) {
    if (n.classList && n.classList.contains("hist-title")) title = n;
    if (n.classList && n.classList.contains("hist-row")) { row = n; break; }
    n = n.parentNode;
  }
  if (!row) return;
  if (title) histSwitch(row.getAttribute("data-agent"), row.getAttribute("data-id"));
  else histLoad(row.getAttribute("data-agent"), row.getAttribute("data-id"));
});

function handleEvent(rec) {
  if (!rec || !rec.type) return;
  switch (rec.type) {
    case "agent_start": setRunning(true); break;
    case "agent_settled": setRunning(false); refreshState(); fpOnAgentWork(); break;
    case "message_start":
      if (rec.message && rec.message.role === "assistant") beginLive(rec.message);
      break;
    case "message_update":
      if (rec.assistantMessageEvent) updateLive(rec.assistantMessageEvent);
      break;
    case "message_end": {
      var m = rec.message;
      if (!m) break;
      if (m.role === "assistant") {
        if (live) { live.row.remove(); live = null; }
        renderMessage(m);
      } else if (m.role === "toolResult") {
        toolCard(m.toolCallId, m.toolName, null, resultText(m.content), m.isError ? "失败" : "完成", !!m.isError);
      } else if (m.role === "user") {
        renderMessage(m);
      } else if (m.role !== "system") {
        renderMessage(m);
      }
      break;
    }
    case "tool_execution_start":
      toolCard(rec.toolCallId, rec.toolName, rec.args == null ? null : rec.args, null, "执行中…", false);
      break;
    case "tool_execution_update":
      toolCard(rec.toolCallId, rec.toolName, rec.args == null ? null : rec.args, resultText(rec.partialResult), "执行中…", false);
      break;
    case "tool_execution_end":
      toolCard(rec.toolCallId, rec.toolName, rec.args == null ? null : rec.args, resultText(rec.result), rec.isError ? "失败" : "完成", !!rec.isError, rec.durationMs);
      fpScheduleRefresh();
      break;
    case "extension_ui_request": onUiRequest(rec); break;
    case "queue_update": updateQueue(rec); break;
    default: break;
  }
}
function updateQueue(rec) {
  var s = (rec.steering || []).length;
  var f = (rec.followUp || []).length;
  var hint = $("#queueHint");
  if (s || f) {
    hint.textContent = "已排队：" + s + " 条转向" + (f ? "，" + f + " 条后续" : "");
    hint.hidden = false;
  } else {
    hint.hidden = true;
    hint.textContent = "";
  }
}

/* ---------- 扩展 UI 对话框 ---------- */
var uiQueue = [];
var uiBusy = false;
function onUiRequest(rec) {
  if (rec.method === "notify") { toast(rec.message || "", rec.notifyType === "error" ? "error" : "info"); return; }
  if (["confirm", "select", "input", "editor"].indexOf(rec.method) === -1) return;
  uiQueue.push(rec);
  showNextUi();
}
async function answerUi(id, obj) {
  var payload = { type: "extension_ui_response", id: id };
  Object.assign(payload, obj);
  try { await rpc(payload); } catch (e) { toast(String(e.message || e), "error"); }
  $("#modal").hidden = true;
  uiBusy = false;
  showNextUi();
}
function showNextUi() {
  if (uiBusy || !uiQueue.length) return;
  uiBusy = true;
  var req = uiQueue.shift();
  var dialog = $("#dialog");
  var title = esc(req.title || "需要你的确认");
  var body = "";
  if (req.method === "confirm") {
    body = "<h3>" + title + "</h3><p>" + esc(req.message || "") + '</p><div class="row"><button class="ghost" data-ans="no">拒绝</button><button class="primary" data-ans="yes">允许</button></div>';
  } else if (req.method === "select") {
    var opts = (req.options || []).map(function (o, i) {
      return '<button class="ghost" data-opt="' + i + '">' + esc(o) + "</button>";
    }).join("");
    body = "<h3>" + title + '</h3><div class="opts">' + opts + '</div><div class="row"><button class="ghost" data-ans="cancel">取消</button></div>';
  } else if (req.method === "input") {
    body = "<h3>" + title + '</h3><input id="ui-input" placeholder="' + esc(req.placeholder || "") + '"><div class="row"><button class="ghost" data-ans="cancel">取消</button><button class="primary" data-ans="ok">确定</button></div>';
  } else if (req.method === "editor") {
    body = "<h3>" + title + '</h3><textarea id="ui-editor">' + esc(req.prefill || "") + '</textarea><div class="row"><button class="ghost" data-ans="cancel">取消</button><button class="primary" data-ans="ok">确定</button></div>';
  }
  dialog.innerHTML = body;
  $("#modal").hidden = false;
  dialog.querySelectorAll("[data-opt]").forEach(function (b) {
    b.addEventListener("click", function () {
      answerUi(req.id, { value: req.options[Number(b.getAttribute("data-opt"))] });
    });
  });
  dialog.querySelectorAll("[data-ans]").forEach(function (b) {
    b.addEventListener("click", function () {
      var a = b.getAttribute("data-ans");
      if (a === "yes") answerUi(req.id, { confirmed: true });
      else if (a === "no") answerUi(req.id, { confirmed: false });
      else if (a === "cancel") answerUi(req.id, { cancelled: true });
      else if (req.method === "input") answerUi(req.id, { value: dialog.querySelector("#ui-input").value || "" });
      else if (req.method === "editor") answerUi(req.id, { value: dialog.querySelector("#ui-editor").value || "" });
    });
  });
}

/* ---------- 状态 / 模型 / 历史 ---------- */
var agentList = [];
var currentAgent = "pi";
var currentAgentModel = null;
function findAgent(id) {
  for (var i = 0; i < agentList.length; i++) if (agentList[i].id === id) return agentList[i];
  return null;
}
function currentAgentName() {
  var a = findAgent(currentAgent);
  return a ? a.name : "智能体";
}
function selectionValue(agentId, model) {
  return JSON.stringify({ agent: agentId, provider: (model && model.provider) || "", id: (model && model.id) || "" });
}
function updateAgentUi() {
  var name = currentAgentName();
  var input = $("#input");
  if (input) input.placeholder = "给 " + name + " 发消息…（Enter 发送，Shift+Enter 换行）";
}
async function refreshAgents(force) {
  var data = await fpApi("/api/agents" + (force ? "?refresh=1" : ""), { timeoutMs: 25000 });
  if (!data || !data.ok) throw new Error((data && data.error) || "智能体探测失败");
  agentList = data.agents || [];
  currentAgent = data.currentAgent || (agentList[0] && agentList[0].id) || "pi";
  currentAgentModel = data.currentModel || null;
  var agentSel = $("#agent");
  agentSel.innerHTML = "";
  for (var i = 0; i < agentList.length; i++) {
    var a = agentList[i];
    var ao = document.createElement("option");
    ao.value = a.id;
    ao.textContent = a.name || a.id;
    agentSel.appendChild(ao);
  }
  if (!agentList.length) {
    var noAgent = document.createElement("option");
    noAgent.textContent = "未检测到智能体";
    agentSel.appendChild(noAgent);
  }
  agentSel.value = currentAgent;
  if (!agentSel.value && agentSel.options.length) agentSel.selectedIndex = 0;
  agentSel.disabled = !agentList.length;
  var activeAgent = findAgent(currentAgent);
  var list = (activeAgent && activeAgent.models) || [];
  var sel = $("#model");
  sel.innerHTML = "";
  for (var j = 0; j < list.length; j++) {
    var m = list[j];
    var o = document.createElement("option");
    o.value = selectionValue(currentAgent, m);
    o.textContent = (activeAgent ? (activeAgent.name || activeAgent.id) + " · " : "") + (m.label || m.id);
    o.title = (activeAgent ? (activeAgent.name || activeAgent.id) + " · " : "") + (m.provider ? m.provider + "/" : "") + m.id;
    sel.appendChild(o);
  }
  if (!list.length) {
    var emptyOpt = document.createElement("option");
    emptyOpt.textContent = "无可用模型";
    emptyOpt.disabled = true;
    sel.appendChild(emptyOpt);
  }
  if (currentAgentModel) {
    var wanted = selectionValue(currentAgent, currentAgentModel);
    sel.value = wanted;
    if (!sel.value) {
      for (var k = 0; k < sel.options.length; k++) {
        var parsed = null;
        try { parsed = JSON.parse(sel.options[k].value); } catch (e) { parsed = null; }
        if (parsed && parsed.agent === currentAgent && parsed.id === currentAgentModel.id) {
          sel.value = sel.options[k].value;
          break;
        }
      }
    }
  }
  if (!sel.value && sel.options.length) sel.selectedIndex = 0;
  sel.disabled = !list.length;
  updateAgentUi();
}
function syncModelSelect(agentId, model) {
  if (!model || !model.id) return;
  var sel = $("#model");
  var v = selectionValue(agentId, model);
  for (var i = 0; i < sel.options.length; i++) {
    if (sel.options[i].value === v) { sel.value = v; return; }
  }
  for (var j = 0; j < sel.options.length; j++) {
    var parsed = null;
    try { parsed = JSON.parse(sel.options[j].value); } catch (e) { parsed = null; }
    if (parsed && parsed.agent === agentId && parsed.id === model.id) {
      sel.value = sel.options[j].value;
      return;
    }
  }
  var o = document.createElement("option");
  o.value = v;
  o.textContent = currentAgentName() + " · " + model.id;
  sel.appendChild(o);
  sel.value = v;
}
async function refreshState() {
  var res = await rpc({ type: "get_state" });
  if (res && res.success && res.data) {
    var d = res.data;
    setRunning(!!d.isStreaming);
    if (d.model) {
      currentAgentModel = d.model;
      syncModelSelect(currentAgent, d.model);
    }
    var name = currentAgentName();
    var sub = name + " · " + (d.model ? d.model.id : "未选择模型");
    if (d.sessionName && d.sessionName !== name) sub += " · " + d.sessionName;
    $("#sub").textContent = sub;
  } else if (res && res.error) {
    $("#sub").textContent = "未连接";
  }
}
async function loadHistory() {
  var res = await rpc({ type: "get_messages" });
  var data = (res && res.success && res.data) || {};
  var msgs = data.messages || [];
  messagesEl.innerHTML = "";
  toolCards.clear();
  live = null;
  if (!msgs.length) showEmpty();
  else {
    hideEmpty();
    for (var i = 0; i < msgs.length; i++) renderMessage(msgs[i]);
  }
  if (data.live && Array.isArray(data.live.content)) {
    beginLive({ role: "assistant", content: data.live.content });
  }
  if (msgs.length) scrollDown(true);
}
async function resync() {
  if (live) { live.row.remove(); live = null; }
  try {
    await refreshAgents(false);
    await refreshState();
    await loadHistory();
    fpLoadDir(FP.dir, true);
    if (FP.openPath) fpReloadOpen(true);
  } catch (e) {
    toast(String(e.message || e), "error");
  }
}

/* ---------- 交互 ---------- */
async function sendPrompt() {
  var input = $("#input");
  var text = input.value.trim();
  if (!text) return;
  if (isRunning && currentAgent !== "pi") {
    toast(currentAgentName() + " 正在运行，请等待完成或先停止", "info");
    return;
  }
  var cmd = { type: "prompt", message: text };
  if (isRunning) cmd.streamingBehavior = "steer";
  var sendBtn = $("#send");
  sendBtn.disabled = true;
  try {
    var res = await rpc(cmd);
    if (res && res.success) {
      input.value = "";
      autoSize();
      if (isRunning) toast("已排队，" + currentAgentName() + " 会在当前步骤后处理", "info");
      else if (res.data && res.data.disposition === "started") {
        setRunning(true);
        refreshState().catch(function () {});
      }
    } else {
      toast("发送失败：" + ((res && res.error) || "未知错误"), "error");
    }
  } catch (e) {
    toast(String(e.message || e), "error");
  }
  sendBtn.disabled = false;
}
var inputEl = $("#input");
function autoSize() {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(inputEl.scrollHeight, 160) + "px";
}
inputEl.addEventListener("input", autoSize);
inputEl.addEventListener("keydown", function (e) {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendPrompt();
  }
});
$("#send").addEventListener("click", sendPrompt);
$("#stop").addEventListener("click", async function () {
  var btn = this;
  btn.disabled = true;
  try {
    var res = await rpc({ type: "abort" });
    if (res && !res.success) toast("停止失败：" + (res.error || ""), "error");
  } catch (e) {
    toast(String(e.message || e), "error");
  }
  btn.disabled = false;
});
$("#agent").addEventListener("change", async function () {
  var agentId = this.value;
  var sel = this;
  var modelSel = $("#model");
  sel.disabled = true;
  modelSel.disabled = true;
  modelSel.innerHTML = "";
  var loadingOpt = document.createElement("option");
  loadingOpt.textContent = "加载模型…";
  loadingOpt.disabled = true;
  modelSel.appendChild(loadingOpt);
  try {
    var res = await fpApi("/api/agent", {
      method: "POST",
      timeoutMs: 15000,
      body: JSON.stringify({ agent: agentId })
    });
    currentAgent = (res && res.currentAgent) || agentId;
    currentAgentModel = (res && res.currentModel) || null;
    await refreshAgents(false);
    await refreshState();
    await loadHistory();
    toast(
      "已切换智能体：" + currentAgentName() +
        ((currentAgentModel && currentAgentModel.id) ? " · " + currentAgentModel.id : ""),
      "ok"
    );
  } catch (e) {
    toast("切换智能体失败：" + String(e.message || e), "error");
    try {
      await refreshAgents(false);
      await refreshState();
    } catch (e2) { /* ignore */ }
  } finally {
    sel.disabled = !agentList.length;
  }
});
$("#model").addEventListener("change", async function () {
  var pick;
  try { pick = JSON.parse(this.value); } catch (e) { return; }
  var sel = this;
  sel.disabled = true;
  try {
    var res = await fpApi("/api/agent", {
      method: "POST",
      timeoutMs: 15000,
      body: JSON.stringify({ agent: pick.agent, model: { provider: pick.provider, id: pick.id } })
    });
    currentAgent = (res && res.currentAgent) || pick.agent;
    currentAgentModel = (res && res.currentModel) || { provider: pick.provider, id: pick.id };
    await refreshAgents(false);
    await refreshState();
    toast("已切换模型：" + currentAgentName() + " · " + ((currentAgentModel && currentAgentModel.id) || pick.id), "ok");
  } catch (e) {
    toast("切换失败：" + String(e.message || e), "error");
    try {
      await refreshAgents(false);
      await refreshState();
    } catch (e2) { /* ignore */ }
  } finally {
    sel.disabled = false;
  }
});
$("#newBtn").addEventListener("click", async function () {
  var res = await rpc({ type: "new_session" });
  if (res && res.success && !(res.data && res.data.cancelled)) {
    messagesEl.innerHTML = "";
    toolCards.clear();
    live = null;
    showEmpty();
    updateQueue({ steering: [], followUp: [] });
    await refreshState();
    await loadHistory();
    toast("已新建会话", "ok");
  } else {
    toast("新建失败：" + ((res && res.error) || "已取消"), "error");
  }
});

/* ---------- 工作区文件管理 ---------- */
var FP = {
  dir: "",
  entries: [],
  openPath: null,
  kind: null,
  mime: null,
  editable: false,
  loadedContent: "",
  dirty: false,
  preview: false,
  webPreview: false,
  size: 0,
  mtimeMs: 0,
  loadSeq: 0,
  openSeq: 0
};
var appEl = $("#app");
var filePaneEl = $("#filePane");
var fpBackdropEl = $("#fpBackdrop");
var fpCrumbEl = $("#fpCrumb");
var fpListEl = $("#fpList");
var fpEmptyEl = $("#fpEmpty");
var fpEditorInnerEl = $("#fpEditorInner");
var fpFileNameEl = $("#fpFileName");
var fpDirtyEl = $("#fpDirty");
var fpMetaEl = $("#fpMeta");
var fpTextEl = $("#fpText");
var fpMarkdownEl = $("#fpMarkdown");
var fpImageWrapEl = $("#fpImageWrap");
var fpImageEl = $("#fpImage");
var fpBinaryEl = $("#fpBinary");
var fpWebEl = $("#fpWeb");
var fpSaveBtn = $("#fpSave");
var fpReloadBtn = $("#fpReload");
var fpDeleteBtn = $("#fpDelete");
var fpPreviewBtn = $("#fpPreviewBtn");
var fpRunBtn = $("#fpRunBtn");
var fpBrowserBtn = $("#fpBrowserBtn");
var fpRefreshTimer = null;

async function fpApi(path, opts) {
  opts = opts || {};
  var timeoutMs = opts.timeoutMs || 15000;
  var fetchOpts = Object.assign({}, opts);
  delete fetchOpts.timeoutMs;
  fetchOpts.headers = Object.assign({ "Content-Type": "application/json" }, fetchOpts.headers || {});
  var timer = null;
  var res;
  try {
    var req = fetch(apiUrl(path), fetchOpts).catch(function (e) {
      throw new Error("无法连接 B 端服务：" + (e.message || e));
    });
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () { reject(new Error("请求超时，服务无响应")); }, timeoutMs);
    });
    res = await Promise.race([req, timeout]);
  } catch (e) {
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  var data = null;
  try { data = await res.json(); } catch (e) { /* ignore */ }
  if (!res.ok) throw new Error((data && data.error) || ("HTTP " + res.status));
  return data || {};
}
function fpJoin(dir, name) {
  var d = String(dir || "").replace(/\/+$/, "");
  var n = String(name || "").replace(/^\/+/, "");
  return d ? d + "/" + n : n;
}
function fpParent(p) {
  var i = String(p || "").lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}
function fpFmtSize(n) {
  n = Number(n || 0);
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}
function fpIcon(e) {
  if (e.type === "dir") return "📁";
  if (e.type === "symlink") return "🔗";
  var n = String(e.name || "").toLowerCase();
  if (/\.(png|jpe?g|gif|webp|svg|bmp|ico)$/.test(n)) return "🖼️";
  if (n.endsWith(".md")) return "📝";
  if (n.endsWith(".pdf")) return "📕";
  return "📄";
}
function fpRawUrl(p, download) {
  var u = "/api/file/raw?path=" + encodeURIComponent(p);
  if (download) u += "&download=1";
  return apiUrl(u);
}
function fpPreviewUrl(p) {
  var clean = String(p || "").replace(/^\/+/, "");
  var encoded = clean.split("/").map(function (seg) { return encodeURIComponent(seg); }).join("/");
  var prefix = TOKEN ? encodeURIComponent(TOKEN) + "/" : "";
  return apiUrl("/preview/" + prefix + encoded);
}
async function fpOpenExternalPreview(path) {
  if (!path) return;
  // 显式要求浏览器新建窗口，而不是复用当前运行控制台的标签页。
  var features = "popup=yes,width=1200,height=800,left=80,top=60";
  var w = null;
  if (FP.openPath === path && FP.dirty) {
    w = window.open("about:blank", "_blank", features);
    await fpSave();
    if (FP.dirty) {
      try { if (w) w.close(); } catch (e) { /* ignore */ }
      toast("保存失败，无法预览当前修改", "error");
      return;
    }
  }
  var base = fpPreviewUrl(path);
  var u = base + (base.indexOf("?") >= 0 ? "&" : "?") + "v=" + Date.now();
  var opened = w;
  if (opened) {
    try {
      opened.opener = null;
      opened.location.href = u;
      return;
    } catch (e) {
      opened = null;
    }
  }
  opened = window.open(u, "_blank", features);
  if (opened) {
    try { opened.opener = null; } catch (e) { /* ignore */ }
  } else {
    toast("浏览器拦截了预览窗口，请允许本站弹出窗口", "error");
  }
}
async function fpShowInlinePreview(path) {
  if (!path) return;
  if (FP.openPath !== path) {
    await fpOpenFile(path);
    if (FP.openPath !== path) return;
  }
  if (FP.kind !== "text" || !/\.(html?|xhtml)$/i.test(FP.openPath || "")) return;
  if (FP.dirty) {
    await fpSave();
    if (FP.dirty) return;
  }
  fpTextEl.hidden = true;
  fpMarkdownEl.hidden = true;
  fpImageWrapEl.hidden = true;
  fpBinaryEl.hidden = true;
  fpWebEl.hidden = false;
  var previewBase = fpPreviewUrl(path);
  fpWebEl.src = previewBase + (previewBase.indexOf("?") >= 0 ? "&" : "?") + "v=" + Date.now();
  fpBrowserBtn.hidden = false;
  FP.webPreview = true;
  fpRunBtn.textContent = "返回编辑";
}
function fpHideInlinePreview() {
  FP.webPreview = false;
  fpWebEl.hidden = true;
  fpWebEl.removeAttribute("src");
  if (FP.kind === "text") {
    fpTextEl.hidden = false;
    fpMarkdownEl.hidden = true;
  }
  if (FP.openPath && /\.(html?|xhtml)$/i.test(FP.openPath)) fpRunBtn.textContent = "运行预览";
}
function fpResetWebPreview() {
  FP.webPreview = false;
  fpWebEl.hidden = true;
  fpWebEl.removeAttribute("src");
  fpRunBtn.hidden = true;
  fpRunBtn.textContent = "运行预览";
  fpBrowserBtn.hidden = true;
}
function fpSetActive() {
  var rows = fpListEl.querySelectorAll(".fp-row");
  rows.forEach(function (r) {
    r.classList.toggle("active", !!FP.openPath && r.getAttribute("data-path") === FP.openPath);
  });
}
function fpRenderCrumb() {
  var html = '<button data-dir="">工作区</button>';
  var acc = "";
  if (FP.dir) {
    FP.dir.split("/").forEach(function (seg) {
      if (!seg) return;
      acc = acc ? acc + "/" + seg : seg;
      html += '<span class="sep">/</span><button data-dir="' + esc(acc) + '">' + esc(seg) + "</button>";
    });
  }
  fpCrumbEl.innerHTML = html;
  fpCrumbEl.querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () { fpLoadDir(b.getAttribute("data-dir") || ""); });
  });
}
function fpRenderList(msg) {
  if (msg) {
    fpListEl.innerHTML = '<div class="fp-empty">' + esc(msg) + "</div>";
    return;
  }
  if (!FP.entries.length) {
    fpListEl.innerHTML = '<div class="fp-empty">空目录<br>点上方 ＋ 新建，或 ⬆ 上传</div>';
    return;
  }
  var html = "";
  for (var i = 0; i < FP.entries.length; i++) {
    var e = FP.entries[i];
    var active = FP.openPath && e.path === FP.openPath ? " active" : "";
    var right = e.type === "dir" ? "" : fpFmtSize(e.size);
    var runnable = e.type !== "dir" && /\.(html?|xhtml)$/i.test(e.name);
    html += '<button type="button" class="fp-row' + active + '" data-path="' + esc(e.path) + '" data-type="' + esc(e.type) + '" title="' + esc(e.path) + '">' +
      '<span class="ficon">' + fpIcon(e) + '</span><span class="fname">' + esc(e.name) + '</span>' +
      (runnable ? '<span class="fp-run" data-run="' + esc(e.path) + '" title="运行预览">▶</span>' : "") +
      '<span class="fsize">' + esc(right) + "</span></button>";
  }
  fpListEl.innerHTML = html;
}
fpListEl.addEventListener("click", function (ev) {
  var runEl = null, rn = ev.target;
  while (rn && rn !== fpListEl) {
    if (rn.classList && rn.classList.contains("fp-run")) { runEl = rn; break; }
    rn = rn.parentNode;
  }
  if (runEl) {
    ev.preventDefault();
    ev.stopPropagation();
    var runPath = runEl.getAttribute("data-run");
    if (runPath) fpShowInlinePreview(runPath);
    return;
  }
  var row = null, n = ev.target;
  while (n && n !== fpListEl) {
    if (n.classList && n.classList.contains("fp-row")) { row = n; break; }
    n = n.parentNode;
  }
  if (!row) return;
  var p = row.getAttribute("data-path");
  if (!p) return;
  if (row.getAttribute("data-type") === "dir") fpLoadDir(p);
  else fpOpenFile(p);
});
async function fpLoadDir(rel, silent) {
  FP.dir = rel || "";
  var seq = ++FP.loadSeq;
  if (!silent) fpRenderList("加载中…");
  try {
    var data = await fpApi("/api/files?path=" + encodeURIComponent(FP.dir));
    if (seq !== FP.loadSeq) return;
    FP.dir = data.path || "";
    FP.entries = data.entries || [];
    fpRenderCrumb();
    fpRenderList();
  } catch (e) {
    if (seq !== FP.loadSeq) return;
    if (!silent) toast("读取目录失败：" + e.message, "error");
    if (silent && FP.entries.length) return;
    FP.entries = [];
    fpRenderCrumb();
    fpRenderList("读取目录失败：" + e.message);
  }
}
function fpSetMeta(data) {
  var parts = [];
  if (data.size != null) parts.push(fpFmtSize(data.size));
  if (data.mtimeMs) parts.push(new Date(data.mtimeMs).toLocaleString());
  if (data.kind === "image") parts.push("图片预览");
  else if (data.kind === "pdf") parts.push("PDF");
  else if (data.kind === "binary") parts.push("二进制");
  else parts.push("文本");
  if (data.reason) parts.push(data.reason);
  fpMetaEl.textContent = parts.join(" · ");
}
function fpUpdateDirty() {
  var d = FP.kind === "text" && fpTextEl.value !== FP.loadedContent;
  FP.dirty = d;
  fpDirtyEl.hidden = !d;
  fpSaveBtn.disabled = !d;
}
function fpClearOpen() {
  FP.openPath = null;
  FP.kind = null;
  FP.dirty = false;
  FP.preview = false;
  FP.loadedContent = "";
  fpEditorInnerEl.hidden = true;
  fpEmptyEl.hidden = false;
  fpTextEl.value = "";
  fpImageEl.removeAttribute("src");
  fpMarkdownEl.innerHTML = "";
  fpBinaryEl.innerHTML = "";
  fpResetWebPreview();
  fpPreviewBtn.hidden = true;
  fpRenderList();
}
function fpShowOpenError(msg) {
  fpEmptyEl.hidden = true;
  fpEditorInnerEl.hidden = false;
  fpFileNameEl.textContent = "打开失败";
  fpFileNameEl.title = "";
  fpMetaEl.textContent = msg;
  fpTextEl.hidden = true;
  fpMarkdownEl.hidden = true;
  fpImageWrapEl.hidden = true;
  fpBinaryEl.hidden = false;
  fpBinaryEl.textContent = msg;
  fpDirtyEl.hidden = true;
  fpSaveBtn.hidden = true;
  fpReloadBtn.hidden = true;
  fpDeleteBtn.hidden = true;
  fpResetWebPreview();
  fpPreviewBtn.hidden = true;
}
async function fpOpenFile(p) {
  if (FP.dirty && !confirm("当前文件有未保存修改，放弃并继续？")) return;
  fpResetWebPreview();
  var seq = ++FP.openSeq;
  try {
    var data = await fpApi("/api/file?path=" + encodeURIComponent(p));
    if (seq !== FP.openSeq) return;
    var openPath = data.path || p;
    FP.openPath = openPath;
    FP.kind = data.kind;
    FP.mime = data.mime;
    FP.editable = !!data.editable;
    FP.loadedContent = data.kind === "text" ? (data.content || "") : "";
    FP.dirty = false;
    FP.preview = false;
    FP.size = data.size;
    FP.mtimeMs = data.mtimeMs;
    fpEmptyEl.hidden = true;
    fpEditorInnerEl.hidden = false;
    fpFileNameEl.textContent = data.name || openPath;
    fpFileNameEl.title = openPath;
    fpSetMeta(data);
    fpDirtyEl.hidden = true;
    fpSaveBtn.disabled = true;
    fpTextEl.hidden = true;
    fpMarkdownEl.hidden = true;
    fpImageWrapEl.hidden = true;
    fpBinaryEl.hidden = true;
    fpResetWebPreview();
    fpPreviewBtn.hidden = true;
    fpReloadBtn.hidden = false;
    fpDeleteBtn.hidden = false;
    if (data.kind === "text") {
      fpTextEl.value = FP.loadedContent;
      fpTextEl.hidden = false;
      fpSaveBtn.hidden = false;
      fpReloadBtn.hidden = false;
      if (/\.(html?|xhtml)$/i.test(openPath)) {
        fpRunBtn.hidden = false;
        fpBrowserBtn.hidden = false;
        fpRunBtn.textContent = "运行预览";
      }
      if (/\.(md|markdown)$/i.test(openPath)) fpPreviewBtn.hidden = false;
      fpPreviewBtn.textContent = "预览";
    } else if (data.kind === "image") {
      fpImageEl.src = fpRawUrl(openPath, false) + "&v=" + Date.now();
      fpImageWrapEl.hidden = false;
      fpSaveBtn.hidden = true;
      fpReloadBtn.hidden = true;
    } else if (data.kind === "pdf") {
      fpBinaryEl.innerHTML = "PDF 文件<br><a target=\"_blank\" rel=\"noopener\" href=\"" + esc(fpRawUrl(openPath, false)) + "\">在新标签页打开</a> · <a href=\"" + esc(fpRawUrl(openPath, true)) + "\">下载</a>";
      fpBinaryEl.hidden = false;
      fpSaveBtn.hidden = true;
      fpReloadBtn.hidden = true;
    } else {
      var reason = data.reason || "二进制文件，无法在线编辑";
      fpBinaryEl.innerHTML = esc(reason) + "<br><a href=\"" + esc(fpRawUrl(openPath, true)) + "\">下载文件</a>";
      fpBinaryEl.hidden = false;
      fpSaveBtn.hidden = true;
      fpReloadBtn.hidden = true;
    }
    fpSetActive();
  } catch (e) {
    if (seq !== FP.openSeq) return;
    toast("打开文件失败：" + e.message, "error");
    if (!FP.openPath || !FP.dirty) fpShowOpenError("打开失败：" + e.message);
  }
}
async function fpSave() {
  if (!FP.openPath || FP.kind !== "text") return;
  var path = FP.openPath;
  var content = fpTextEl.value;
  fpSaveBtn.disabled = true;
  try {
    var data = await fpApi("/api/file", {
      method: "POST",
      body: JSON.stringify({ path: path, content: content })
    });
    if (FP.openPath === path) {
      FP.loadedContent = content;
      FP.size = data.size;
      FP.mtimeMs = data.mtimeMs;
      fpUpdateDirty();
      fpSetMeta({ size: data.size, mtimeMs: data.mtimeMs, kind: "text" });
      if (FP.preview) fpMarkdownEl.innerHTML = md(content);
    }
    toast("已保存 " + path, "ok");
    fpLoadDir(FP.dir, true);
  } catch (e) {
    toast("保存失败：" + e.message, "error");
    fpUpdateDirty();
  }
}
async function fpReloadOpen(silent) {
  if (!FP.openPath) return;
  if (FP.dirty) {
    if (silent) return;
    if (!confirm("放弃未保存的修改并重新加载？")) return;
  }
  var path = FP.openPath;
  if (FP.kind === "image") {
    fpImageEl.src = fpRawUrl(path, false) + "&v=" + Date.now();
    if (!silent) toast("已重新加载", "ok");
    return;
  }
  if (FP.webPreview) {
    var previewBase = fpPreviewUrl(path);
    fpWebEl.src = previewBase + (previewBase.indexOf("?") >= 0 ? "&" : "?") + "v=" + Date.now();
    if (!silent) toast("已重新加载", "ok");
    return;
  }
  if (FP.kind !== "text") return;
  try {
    var data = await fpApi("/api/file?path=" + encodeURIComponent(path));
    if (FP.openPath !== path) return;
    if (data.kind !== "text") {
      FP.dirty = false;
      await fpOpenFile(path);
      return;
    }
    var content = data.content || "";
    if (content !== FP.loadedContent) {
      FP.loadedContent = content;
      FP.size = data.size;
      FP.mtimeMs = data.mtimeMs;
      fpTextEl.value = content;
      FP.dirty = false;
      fpUpdateDirty();
      fpSetMeta(data);
      if (FP.preview) fpMarkdownEl.innerHTML = md(content);
      if (!silent) toast("已重新加载", "ok");
      else toast("文件已更新", "info");
    } else if (!silent) {
      toast("文件没有变化", "info");
    }
    fpSetActive();
  } catch (e) {
    if (!silent) toast("重新加载失败：" + e.message, "error");
  }
}
async function fpDeleteOpen() {
  if (!FP.openPath) return;
  var path = FP.openPath;
  if (!confirm("确定删除 " + path + " ？")) return;
  try {
    await fpApi("/api/files/delete", { method: "POST", body: JSON.stringify({ path: path }) });
    toast("已删除 " + path, "ok");
    fpClearOpen();
    await fpLoadDir(FP.dir, true);
  } catch (e) {
    toast("删除失败：" + e.message, "error");
  }
}
function fpOnAgentWork() {
  fpLoadDir(FP.dir, true);
  if (FP.openPath) fpReloadOpen(true);
}
function fpScheduleRefresh() {
  clearTimeout(fpRefreshTimer);
  fpRefreshTimer = setTimeout(fpOnAgentWork, 700);
}
function fpIsMobile() {
  return window.matchMedia("(max-width: 860px)").matches;
}
function fpClosePane() {
  if (fpIsMobile()) {
    filePaneEl.classList.remove("open");
    fpBackdropEl.hidden = true;
  } else {
    appEl.classList.add("files-collapsed");
  }
}
function fpOpenPane() {
  if (fpIsMobile()) {
    filePaneEl.classList.add("open");
    fpBackdropEl.hidden = false;
  } else {
    appEl.classList.remove("files-collapsed");
  }
}
$("#filesBtn").addEventListener("click", function () {
  if (fpIsMobile()) {
    if (filePaneEl.classList.contains("open")) fpClosePane(); else fpOpenPane();
  } else {
    appEl.classList.toggle("files-collapsed");
  }
});
$("#fpClose").addEventListener("click", fpClosePane);
fpBackdropEl.addEventListener("click", fpClosePane);
$("#fpRefresh").addEventListener("click", function () {
  fpLoadDir(FP.dir, false);
  if (FP.openPath) fpReloadOpen(true);
});
$("#fpNewFile").addEventListener("click", async function () {
  var name = prompt("新建文件（相对于当前目录，可含子目录）", "");
  if (!name || !name.trim()) return;
  name = name.trim().replace(/^\/+/, "");
  var rel = name.indexOf("/") >= 0 ? fpJoin(FP.dir, name) : fpJoin(FP.dir, name);
  try {
    await fpApi("/api/file", { method: "POST", body: JSON.stringify({ path: rel, content: "" }) });
    await fpLoadDir(FP.dir, true);
    await fpOpenFile(rel);
    toast("已新建 " + rel, "ok");
  } catch (e) {
    toast("新建失败：" + e.message, "error");
  }
});
$("#fpNewDir").addEventListener("click", async function () {
  var name = prompt("新建文件夹（相对于当前目录）", "新文件夹");
  if (!name || !name.trim()) return;
  name = name.trim().replace(/^\/+/, "");
  var rel = fpJoin(FP.dir, name);
  try {
    await fpApi("/api/files/mkdir", { method: "POST", body: JSON.stringify({ path: rel }) });
    await fpLoadDir(FP.dir, true);
    toast("已新建目录 " + rel, "ok");
  } catch (e) {
    toast("新建目录失败：" + e.message, "error");
  }
});
$("#fpUpload").addEventListener("click", function () {
  var inp = $("#fpUploadInput");
  inp.value = "";
  inp.click();
});
$("#fpUploadInput").addEventListener("change", function () {
  var file = this.files && this.files[0];
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) { toast("文件超过 8MB，无法上传", "error"); return; }
  var rel = fpJoin(FP.dir, file.name);
  var exists = FP.entries.some(function (e) { return e.name === file.name; });
  if (exists && !confirm("当前目录已存在 " + file.name + "，覆盖吗？")) return;
  var reader = new FileReader();
  reader.onload = async function () {
    try {
      var dataUrl = String(reader.result || "");
      var b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      await fpApi("/api/file", {
        method: "POST",
        body: JSON.stringify({ path: rel, encoding: "base64", content: b64 })
      });
      toast("已上传 " + file.name, "ok");
      await fpLoadDir(FP.dir, true);
      if (!FP.openPath || FP.openPath === rel) fpOpenFile(rel);
    } catch (e) {
      toast("上传失败：" + e.message, "error");
    }
  };
  reader.onerror = function () { toast("读取文件失败", "error"); };
  reader.readAsDataURL(file);
});
fpTextEl.addEventListener("input", fpUpdateDirty);
fpTextEl.addEventListener("keydown", function (e) {
  if ((e.ctrlKey || e.metaKey) && (e.key === "s" || e.key === "S")) {
    e.preventDefault();
    if (!fpSaveBtn.disabled) fpSave();
  }
});
fpSaveBtn.addEventListener("click", fpSave);
fpReloadBtn.addEventListener("click", function () { fpReloadOpen(false); });
fpDeleteBtn.addEventListener("click", fpDeleteOpen);
fpRunBtn.addEventListener("click", function () {
  if (!FP.openPath) return;
  if (FP.webPreview) fpHideInlinePreview();
  else fpShowInlinePreview(FP.openPath);
});
fpBrowserBtn.addEventListener("click", function () {
  if (!FP.openPath) return;
  fpOpenExternalPreview(FP.openPath);
});
fpPreviewBtn.addEventListener("click", function () {
  if (FP.kind !== "text") return;
  FP.preview = !FP.preview;
  if (FP.preview) {
    fpMarkdownEl.innerHTML = md(fpTextEl.value);
    fpMarkdownEl.hidden = false;
    fpTextEl.hidden = true;
    fpPreviewBtn.textContent = "编辑";
  } else {
    fpMarkdownEl.hidden = true;
    fpTextEl.hidden = false;
    fpPreviewBtn.textContent = "预览";
  }
});
$("#offlineReload").addEventListener("click", function () { location.reload(); });
window.addEventListener("beforeunload", function (e) {
  if (FP.dirty) {
    e.preventDefault();
    e.returnValue = "";
  }
});
fpLoadDir("");

/* ---------- SSE 连接 ---------- */
var connectedOnce = false;
var sse = null;
var sseRetryTimer = null;
var sseRetryDelay = 1500;
var sseOpen = false;
var lastSseAt = 0;
function sseClose() {
  if (sse) {
    var old = sse;
    sse = null;
    try { old.close(); } catch (e) { /* ignore */ }
  }
}
function sseSchedule(delay) {
  if (sseRetryTimer) clearTimeout(sseRetryTimer);
  sseRetryTimer = setTimeout(function () {
    sseRetryTimer = null;
    connectSSE();
  }, Math.max(300, delay || 1500));
}
function connectSSE() {
  sseClose();
  sseOpen = false;
  var es;
  try {
    es = new EventSource(apiUrl("/api/events"));
  } catch (e) {
    setNet(false);
    sseSchedule(3000);
    return;
  }
  sse = es;
  var opened = false;
  var openTimer = setTimeout(function () {
    if (opened || sse !== es) return;
    sseClose();
    sseOpen = false;
    setNet(false);
    sseSchedule(2000);
  }, 6000);
  es.onopen = async function () {
    if (sse !== es) return;
    opened = true;
    clearTimeout(openTimer);
    sseRetryDelay = 1500;
    sseOpen = true;
    lastSseAt = Date.now();
    setNet(true);
    if (connectedOnce) {
      await resync();
    } else {
      connectedOnce = true;
      try {
        await refreshAgents(false);
        await refreshState();
        await loadHistory();
      } catch (e) {
        toast(String(e.message || e), "error");
      }
    }
  };
  es.onerror = function () {
    if (sse !== es) return;
    opened = true;
    clearTimeout(openTimer);
    sseClose();
    sseOpen = false;
    setNet(false);
    sseSchedule(sseRetryDelay);
    sseRetryDelay = Math.min(Math.ceil(sseRetryDelay * 1.5), 5000);
  };
  es.onmessage = function (ev) {
    if (sse !== es) return;
    lastSseAt = Date.now();
    var m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.kind === "ping") return;
    if (m.kind === "pi") handleEvent(m.record);
    else if (m.kind === "status") {
      if (currentAgent === "pi" && !m.alive) setRunning(false);
    }
  };
}
setInterval(function () {
  if (sse && sseOpen && Date.now() - lastSseAt > 45000) {
    sseClose();
    sseOpen = false;
    setNet(false);
    sseRetryDelay = 1500;
    sseSchedule(1000);
  }
}, 10000);
setInterval(function () {
  if (sse && sseOpen) refreshAgents(false).catch(function () {});
}, 30000);
window.addEventListener("online", function () {
  if (!sseOpen) {
    sseRetryDelay = 1500;
    sseSchedule(500);
  }
});
document.addEventListener("visibilitychange", function () {
  if (!document.hidden && (!sseOpen || Date.now() - lastSseAt > 45000)) {
    sseRetryDelay = 1500;
    sseSchedule(300);
  }
});
connectSSE();
</script>
</body>
</html>`;

/* ------------------------- 启动 ------------------------- */

function lanIPv4() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family === "IPv4" && !ni.internal) out.push({ name, address: ni.address });
    }
  }
  return out;
}

let mdnsSocket = null;
// 改名前后的名字都响应，旧书签继续可用
const MDNS_NAMES = ["agentweb.local", "piweb.local"];
function encodeDnsName(name) {
  const parts = String(name).split(".").filter(Boolean);
  const bufs = [];
  for (const p of parts) {
    const b = Buffer.from(p, "utf8");
    bufs.push(Buffer.from([b.length]), b);
  }
  bufs.push(Buffer.from([0]));
  return Buffer.concat(bufs);
}
function decodeDnsName(buf, offset) {
  const parts = [];
  let off = offset;
  for (let guard = 0; guard < 64; guard++) {
    if (off >= buf.length) return null;
    const len = buf[off++];
    if (len === 0) return { name: parts.join("."), next: off };
    if ((len & 0xc0) !== 0) return null;
    if (off + len > buf.length) return null;
    parts.push(buf.slice(off, off + len).toString("utf8"));
    off += len;
  }
  return null;
}
function mdnsResponse(queryId, ip, hostname) {
  const name = encodeDnsName(hostname);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(queryId, 0);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(0, 4);
  header.writeUInt16BE(1, 6);
  const answer = Buffer.alloc(10 + 4);
  answer.writeUInt16BE(1, 0);
  answer.writeUInt16BE(0x8001, 2);
  answer.writeUInt32BE(60, 4);
  answer.writeUInt16BE(4, 8);
  const octets = String(ip).split(".").map((x) => Number(x) & 255);
  answer[10] = octets[0];
  answer[11] = octets[1];
  answer[12] = octets[2];
  answer[13] = octets[3];
  return Buffer.concat([header, name, answer]);
}
function pickLocalIp(queryAddr) {
  const ips = lanIPv4();
  if (!ips.length) return "127.0.0.1";
  const want = String(queryAddr || "").split(".").slice(0, 3).join(".");
  const same = ips.find((x) => x.address.split(".").slice(0, 3).join(".") === want);
  return (same || ips[0]).address;
}
function startMdns() {
  if (!envFlag("MDNS", true) || (HOST !== "0.0.0.0" && HOST !== "::")) return;
  try {
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    mdnsSocket = sock;
    sock.on("error", (err) => {
      console.error(new Date().toISOString() + " mDNS 不可用: " + err.message);
      try { sock.close(); } catch { /* ignore */ }
      if (mdnsSocket === sock) mdnsSocket = null;
    });
    sock.on("message", (msg, rinfo) => {
      try {
        if (!msg || msg.length < 12) return;
        if (msg.readUInt16BE(2) & 0x8000) return;
        const qd = msg.readUInt16BE(4);
        if (qd < 1) return;
        let off = 12;
        let matched = null;
        for (let i = 0; i < qd; i++) {
          const q = decodeDnsName(msg, off);
          if (!q) return;
          off = q.next;
          if (off + 4 > msg.length) return;
          const qtype = msg.readUInt16BE(off);
          off += 4;
          const qn = q.name.toLowerCase();
          if (MDNS_NAMES.includes(qn) && (qtype === 1 || qtype === 255)) matched = qn;
        }
        if (!matched) return;
        const resp = mdnsResponse(msg.readUInt16BE(0), pickLocalIp(rinfo.address), matched);
        if (rinfo.port === 5353) sock.send(resp, 0, resp.length, 5353, "224.0.0.251");
        else sock.send(resp, 0, resp.length, rinfo.port, rinfo.address);
      } catch {
        /* ignore malformed packets */
      }
    });
    sock.bind(5353, () => {
      try { sock.setMulticastTTL(255); } catch { /* ignore */ }
      for (const ip of lanIPv4()) {
        try { sock.addMembership("224.0.0.251", ip.address); } catch { /* ignore */ }
      }
      console.log("mDNS 地址: http://" + MDNS_NAMES[0] + ":" + PORT + " (需客户端支持 .local 解析)");
      const announce = mdnsResponse(0, lanIPv4().length ? lanIPv4()[0].address : "127.0.0.1", MDNS_NAMES[0]);
      try { sock.send(announce, 0, announce.length, 5353, "224.0.0.251"); } catch { /* ignore */ }
    });
  } catch {
    /* mDNS 只是额外便利功能，失败不影响网页服务 */
  }
}

server.listen(PORT, HOST, () => {
  const tokenPart = TOKEN ? "/?token=" + encodeURIComponent(TOKEN) : "";
  const shown = HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST;
  console.log("agent-web 已启动: http://" + shown + ":" + PORT + tokenPart);
  if (HOST === "0.0.0.0" || HOST === "::") {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const ni of nets[name] || []) {
        if (ni.family === "IPv4" && !ni.internal) {
          console.log("局域网访问: http://" + ni.address + ":" + PORT + tokenPart + " (" + name + ")");
        }
      }
    }
  }
  console.log("提示: 手机地址会随 Wi-Fi 变化，若网页打不开请看上面的最新局域网地址。");
  console.log("工作目录: " + CWD + "   pi: " + PI_BIN);
  startMdns();
});

function shutdown() {
  const allPiBridges = new Set(piBridges.values());
  allPiBridges.add(bridge);
  for (const b of allPiBridges) b.shutdown();
  for (const opencodeRt of opencodeContextList()) {
    if (opencodeRt && opencodeRt.run) {
      opencodeRt.aborted = true;
      try {
        opencodeRt.run.ac.abort();
      } catch {
        /* ignore */
      }
    }
  }
  if (opencodeServer.proc) {
    try {
      opencodeServer.proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  for (const rt of codexContextList()) {
    if (!rt || !rt.proc) continue;
    rt.aborted = true;
    try {
      rt.proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  for (const rt of opencodeContextList()) {
    if (!rt || !rt.proc) continue;
    rt.aborted = true;
    try {
      rt.proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  server.close();
  if (mdnsSocket) {
    try { mdnsSocket.close(); } catch { /* ignore */ }
  }
  setTimeout(() => process.exit(0), 500).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("uncaughtException", (err) => {
  console.error(new Date().toISOString() + " uncaughtException:", err && err.stack ? err.stack : err);
});
process.on("unhandledRejection", (err) => {
  console.error(new Date().toISOString() + " unhandledRejection:", err && err.stack ? err.stack : err);
});
server.on("error", (err) => {
  console.error(new Date().toISOString() + " server error:", err && err.stack ? err.stack : err);
});
server.on("clientError", (err, socket) => {
  try { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); } catch { /* ignore */ }
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;
server.requestTimeout = 0;
