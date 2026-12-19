import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_AGENT = path.join(ROOT, "test", "fake-agent.mjs");
const FAKE_FAIL = path.join(ROOT, "test", "fake-fail.mjs");
const FAKE_FILE_AGENT = path.join(ROOT, "test", "fake-file-agent.mjs");
const FAKE_WORKBUDDY = path.join(ROOT, "test", "fake-workbuddy.mjs");

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || "agent-web-test-"));
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}
async function waitFor(fn, timeout = 12000, interval = 60) {
  const end = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw lastErr || new Error("等待超时");
}
async function startProcess(script, env, healthPath = "/api/status") {
  const port = env.PORT ? Number(env.PORT) : await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, script)], {
    env: Object.assign({}, process.env, env, { PORT: String(port), HOST: "127.0.0.1" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (c) => { logs += c.toString(); });
  child.stderr.on("data", (c) => { logs += c.toString(); });
  const base = "http://127.0.0.1:" + port;
  const healthUrl = base + healthPath + (env.AGENT_WEB_TOKEN ? "?token=" + encodeURIComponent(env.AGENT_WEB_TOKEN) : "");
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error("进程提前退出: " + script + "\n" + logs);
    const res = await fetch(healthUrl);
    return res.status < 500;
  }, 15000, 80);
  return {
    base,
    port,
    child,
    logs: () => logs,
    stop: () => {
      try { child.kill(); } catch { /* ignore */ }
    },
  };
}
async function api(base, token, pathname, opts = {}) {
  const url = new URL(pathname, base);
  if (token && opts.tokenIn !== "cookie") url.searchParams.set("token", token);
  const headers = Object.assign({}, opts.headers || {});
  if (token && opts.tokenIn === "bearer") headers.Authorization = "Bearer " + token;
  if (token && opts.tokenIn === "cookie") headers.Cookie = opts.cookie || ("agent_web_token=" + encodeURIComponent(token));
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method: opts.method || "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text, headers: res.headers };
}
async function openSse(base, token, headers) {
  const ac = new AbortController();
  const url = new URL("/api/events", base);
  if (token) url.searchParams.set("token", token);
  const res = await fetch(url, { signal: ac.signal, headers: Object.assign({ Accept: "text/event-stream" }, headers || {}) });
  assert.equal(res.status, 200, "SSE 状态码应为 200");
  const events = [];
  const waiters = [];
  const pump = (async () => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data:")) continue;
            let msg;
            try { msg = JSON.parse(line.slice(5).trim()); } catch { continue; }
            events.push(msg);
            for (const w of waiters.slice()) {
              if (w.pred(msg, events)) {
                waiters.splice(waiters.indexOf(w), 1);
                w.resolve(events);
              }
            }
          }
        }
      }
    } catch { /* aborted */ }
  })();
  return {
    events,
    waitFor(pred, timeout = 10000) {
      if (events.some((m) => pred(m, events))) return Promise.resolve(events);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("SSE 等待超时: " + JSON.stringify(events.slice(-4)))), timeout);
        waiters.push({
          pred,
          resolve: (evs) => { clearTimeout(timer); resolve(evs); },
        });
      });
    },
    async close() {
      try { ac.abort(); } catch { /* ignore */ }
      try { await pump; } catch { /* ignore */ }
    },
  };
}
function fakeSpec(id, extra) {
  return Object.assign(
    {
      id,
      name: "Fake " + id,
      command: "node",
      args: [FAKE_AGENT, "--prompt", "{{prompt}}"],
      prompt_via: "arg",
      input_format: "text",
      env: ["FAKE_DELAY_MS=60"],
      timeout_seconds: 30,
    },
    extra || {}
  );
}
async function getMessages(base, token, tokenIn) {
  const r = await api(base, token, "/api/command", { method: "POST", tokenIn, body: { type: "get_messages" } });
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true, JSON.stringify(r.json));
  return r.json.data.messages || [];
}
function assistantText(messages) {
  return messages
    .filter((m) => m && m.role === "assistant")
    .map((m) => (Array.isArray(m.content) ? m.content.map((b) => (b && (b.text || b.thinking)) || "").join("") : ""))
    .join("\n");
}

/* ============================ 1. 单用户内核 ============================ */

test("单用户：探测、调用、空模型回退、SSE、鉴权与文件安全", async (t) => {
  const tmp = tmpDir("agent-web-single-");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(tmp, "secret.txt"), "TOP_SECRET");
  const token = "single-token-123";
  const server = await startProcess("agent-web.mjs", {
    AGENT_WEB_CWD: ws,
    AGENT_WEB_TOKEN: token,
    AGENT_WEB_AGENTS: JSON.stringify([fakeSpec("fakecli", { FAKE_DELAY_MS: "40" })]),
    AGENT_WEB_STATE: path.join(tmp, "state.json"),
    AGENT_WEB_HISTORY_DIR: path.join(tmp, "history"),
    AGENT_WEB_SCAN_MS: "0",
    AGENT_WEB_MDNS: "0",
  });
  t.after(() => {
    server.stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // 页面
  const page = await fetch(server.base + "/");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /id="agentMgrBtn"/);
  assert.match(html, /id="loginOverlay"/);
  assert.match(html, /id="userBtn"/);

  // 鉴权
  assert.equal((await api(server.base, "", "/api/status")).status, 401);
  assert.equal((await api(server.base, "wrong-token", "/api/status")).status, 401);
  assert.equal((await api(server.base, token, "/api/status")).status, 200);

  // Cookie 登录
  const login = await api(server.base, "", "/api/login", { method: "POST", body: { token } });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get("set-cookie") || "";
  assert.match(setCookie, /agent_web_token=/);
  assert.match(setCookie, /HttpOnly/i);
  const cookie = setCookie.split(";")[0];
  const statusByCookie = await fetch(server.base + "/api/status", { headers: { Cookie: cookie } });
  assert.equal(statusByCookie.status, 200);
  const badLogin = await api(server.base, "", "/api/login", { method: "POST", body: { token: "nope" } });
  assert.equal(badLogin.status, 401);

  // 智能体探测：规格里没有 models，仍应回退默认模型
  const agents = await api(server.base, token, "/api/agents?refresh=1");
  assert.equal(agents.status, 200);
  const fake = (agents.json.agents || []).find((a) => a.id === "fakecli");
  assert.ok(fake, "应探测到 fakecli: " + JSON.stringify(agents.json));
  assert.equal(fake.available, true);
  assert.ok(fake.bin && fake.bin.length > 0, "应返回可执行文件绝对路径");
  assert.ok(Array.isArray(fake.models) && fake.models.length >= 1, "空模型应回退默认模型");

  // 一键测试接口
  const testRes = await api(server.base, token, "/api/agents/test", { method: "POST", body: { agent: "fakecli" } });
  assert.equal(testRes.status, 200);
  assert.equal(testRes.json.ok, true, JSON.stringify(testRes.json));

  // 选择智能体
  const pick = await api(server.base, token, "/api/agent", { method: "POST", body: { agent: "fakecli" } });
  assert.equal(pick.status, 200);
  assert.equal(pick.json.ok, true);

  // 流式对话
  const sse = await openSse(server.base, token);
  const prompt = await api(server.base, token, "/api/command", { method: "POST", body: { type: "prompt", message: "hello-single" } });
  assert.equal(prompt.status, 200);
  assert.equal(prompt.json.success, true, JSON.stringify(prompt.json));
  await sse.waitFor((m) => m.kind === "pi" && m.record && m.record.type === "agent_settled");
  await sse.close();

  const messages = await waitFor(async () => {
    const list = await getMessages(server.base, token);
    return assistantText(list).includes("FAKE_REPLY:hello-single") ? list : null;
  }, 8000);
  assert.match(assistantText(messages), /FAKE_REPLY:hello-single/);

  // 文件写入 / 读取 / 预览
  const write = await api(server.base, token, "/api/file", { method: "POST", body: { path: "page.html", content: "<html><body><h1>Hi</h1><script src=\"/app.js\"></script></body></html>" } });
  assert.equal(write.status, 200);
  const read = await api(server.base, token, "/api/file?path=page.html");
  assert.equal(read.status, 200);
  assert.match(JSON.stringify(read.json), /<h1>Hi<\/h1>/);
  const preview = await fetch(server.base + "/preview/" + encodeURIComponent(token) + "/page.html");
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /Hi/);
  assert.equal((await fetch(server.base + "/preview/page.html")).status, 401);

  // 路径越界与符号链接逃逸
  for (const p of ["../secret.txt", "..%2Fsecret.txt", path.join("..", "secret.txt")]) {
    const bad = await api(server.base, token, "/api/file?path=" + encodeURIComponent(p));
    assert.ok(bad.status >= 400, "越界读取应被拒绝: " + p + " => " + bad.status);
  }
  let symlinkOk = false;
  try {
    fs.symlinkSync(path.join(tmp, "secret.txt"), path.join(ws, "link.txt"), "file");
    symlinkOk = true;
  } catch { /* 某些 Windows 无权限，跳过 */ }
  if (symlinkOk) {
    const bad = await api(server.base, token, "/api/file?path=link.txt");
    assert.ok(bad.status >= 400, "符号链接逃逸应被拒绝");
  }
});

/* ============================ 2. 多用户网关 ============================ */

test("多用户网关：隔离、鉴权、并发与空闲回收", async (t) => {
  const tmp = tmpDir("agent-web-gateway-");
  const usersFile = path.join(tmp, "users.json");
  const users = {
    users: [
      { id: "alice", name: "Alice", token: "alice-token", maxConcurrent: 4 },
      { id: "bob", name: "Bob", token: "bob-token", maxConcurrent: 4 },
    ],
    defaults: { workspaceRoot: path.join(tmp, "data"), workerIdleMs: 5000, maxWorkers: 4 },
  };
  fs.writeFileSync(usersFile, JSON.stringify(users, null, 2));
  const specs = [fakeSpec("fakecli", { env: ["FAKE_DELAY_MS=150"] }), fakeSpec("fakecli2", { env: ["FAKE_DELAY_MS=150"] })];
  // 伪造共享主目录下的原生 CLI 历史会话：分别属于 alice / bob 的工作区。
  const aliceWs = path.join(tmp, "data", "alice", "workspace");
  const bobWs = path.join(tmp, "data", "bob", "workspace");
  const piHome = path.join(tmp, "pi-home");
  const claudeHome = path.join(tmp, "claude-home");
  const writePiSession = (file, id, cwd, secret) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = [
      JSON.stringify({ type: "session", id, cwd, timestamp: "2026-12-19T00:00:00.000Z" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: secret }] }, timestamp: "2026-12-19T00:00:01.000Z" }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "reply-" + id }] }, timestamp: "2026-12-19T00:00:02.000Z" }),
    ];
    fs.writeFileSync(file, lines.join("\n") + "\n");
  };
  const claudeDirName = (cwd) => path.resolve(cwd).replace(/[:\\/]/g, "-");
  const writeClaudeSession = (id, cwd, secret) => {
    const dir = path.join(claudeHome, "projects", claudeDirName(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const lines = [
      JSON.stringify({ type: "user", sessionId: id, cwd, timestamp: "2026-12-19T00:00:00.000Z", message: { role: "user", content: secret } }),
      JSON.stringify({ type: "assistant", sessionId: id, cwd, timestamp: "2026-12-19T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "reply-" + id }] } }),
    ];
    fs.writeFileSync(path.join(dir, id + ".jsonl"), lines.join("\n") + "\n");
  };
  writePiSession(path.join(piHome, "sessions", "alice-proj", "pi-alice-session.jsonl"), "pi-alice-session", aliceWs, "PIALICE_SECRET");
  writePiSession(path.join(piHome, "sessions", "bob-proj", "pi-bob-session.jsonl"), "pi-bob-session", bobWs, "PIBOB_SECRET");
  writeClaudeSession("claude-alice-session", aliceWs, "CLAUDEALICE_SECRET");
  writeClaudeSession("claude-bob-session", bobWs, "CLAUDEBOB_SECRET");
  const gw = await startProcess("agent-gateway.mjs", {
    AGENT_WEB_USERS_FILE: usersFile,
    AGENT_WEB_AGENTS: JSON.stringify(specs),
    AGENT_WEB_SCAN_MS: "0",
    AGENT_WEB_MDNS: "0",
    PI_CODING_AGENT_DIR: piHome,
    PI_CODING_AGENT_SESSION_DIR: path.join(piHome, "sessions"),
    CLAUDE_CONFIG_DIR: claudeHome,
  }, "/health");
  t.after(() => {
    gw.stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // 公共健康检查与页面
  const health = await api(gw.base, "", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.mode, "multi-user");
  assert.equal(health.json.users, 2);
  const page = await fetch(gw.base + "/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="loginOverlay"/);

  // 未鉴权 / 错误令牌
  assert.equal((await api(gw.base, "", "/api/status")).status, 401);
  assert.equal((await api(gw.base, "bad", "/api/status")).status, 401);

  // 两个用户分别可用（懒启动 worker）
  const stA = await waitFor(async () => {
    const r = await api(gw.base, "alice-token", "/api/status");
    return r.status === 200 ? r : null;
  }, 15000);
  assert.match(stA.json.workspace, /alice/);
  const stB = await waitFor(async () => {
    const r = await api(gw.base, "bob-token", "/api/status");
    return r.status === 200 ? r : null;
  }, 15000);
  assert.match(stB.json.workspace, /bob/);
  assert.notEqual(stA.json.workspace, stB.json.workspace);

  // /api/me 与登录 Cookie
  const me = await api(gw.base, "alice-token", "/api/me", { tokenIn: "bearer" });
  assert.equal(me.status, 200);
  assert.equal(me.json.id, "alice");
  assert.equal(me.json.multiUser, true);
  const login = await api(gw.base, "", "/api/login", { method: "POST", body: { token: "bob-token" } });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  const meByCookie = await api(gw.base, "", "/api/me", { headers: { Cookie: cookie } });
  assert.equal(meByCookie.status, 200);
  assert.equal(meByCookie.json.id, "bob");

  // 文件隔离
  let r = await api(gw.base, "alice-token", "/api/file", { method: "POST", body: { path: "a.txt", content: "only-alice" } });
  assert.equal(r.status, 200);
  r = await api(gw.base, "bob-token", "/api/file", { method: "POST", body: { path: "b.txt", content: "only-bob" } });
  assert.equal(r.status, 200);
  const aliceFiles = await api(gw.base, "alice-token", "/api/files");
  assert.ok(aliceFiles.json.entries.some((e) => e.name === "a.txt"));
  assert.ok(!aliceFiles.json.entries.some((e) => e.name === "b.txt"));
  const bobFiles = await api(gw.base, "bob-token", "/api/files");
  assert.ok(bobFiles.json.entries.some((e) => e.name === "b.txt"));
  assert.ok(!bobFiles.json.entries.some((e) => e.name === "a.txt"));
  // 越界访问另一个用户的工作区
  const escape = await api(gw.base, "alice-token", "/api/file?path=" + encodeURIComponent("../../bob/workspace/b.txt"));
  assert.ok(escape.status >= 400, "跨用户路径应被拒绝，实际 " + escape.status);
  // 磁盘上的独立目录
  assert.equal(fs.readFileSync(path.join(tmp, "data", "alice", "workspace", "a.txt"), "utf8"), "only-alice");
  assert.equal(fs.readFileSync(path.join(tmp, "data", "bob", "workspace", "b.txt"), "utf8"), "only-bob");

  // 原生历史会话按工作区隔离（Pi / Claude 共享用户主目录历史目录）
  const agA = await api(gw.base, "alice-token", "/api/agents?refresh=1");
  assert.equal(agA.status, 200, agA.text);
  const histA = await api(gw.base, "alice-token", "/api/history/sessions");
  assert.equal(histA.status, 200, histA.text);
  const idsA = (histA.json.sessions || []).map((s) => s.agent + "|" + s.id);
  assert.ok(idsA.includes("pi|pi-alice-session"), "Alice 应看到自己的 Pi 会话: " + JSON.stringify(idsA));
  assert.ok(idsA.includes("claude|claude-alice-session"), "Alice 应看到自己的 Claude 会话: " + JSON.stringify(idsA));
  assert.ok(!idsA.includes("pi|pi-bob-session"), "Alice 不应看到 Bob 的 Pi 会话");
  assert.ok(!idsA.includes("claude|claude-bob-session"), "Alice 不应看到 Bob 的 Claude 会话");
  const histB = await api(gw.base, "bob-token", "/api/history/sessions");
  const idsB = (histB.json.sessions || []).map((s) => s.agent + "|" + s.id);
  assert.ok(idsB.includes("pi|pi-bob-session"));
  assert.ok(!idsB.includes("pi|pi-alice-session"));
  // 即使知道对方会话 ID，也不能读取或切换到其他用户的会话
  for (const [agent, id, ownAgent, ownId] of [
    ["pi", "pi-bob-session", "pi", "pi-alice-session"],
    ["claude", "claude-bob-session", "claude", "claude-alice-session"],
  ]) {
    const denied = await api(gw.base, "alice-token", "/api/history/session?agent=" + agent + "&id=" + encodeURIComponent(id));
    assert.equal(denied.status, 404, "跨用户读取 " + agent + " 会话应 404，实际 " + denied.status + " " + denied.text);
    assert.ok(!denied.text.includes("SECRET"), "不应泄露对方会话内容");
    const deniedSwitch = await api(gw.base, "alice-token", "/api/history/switch", { method: "POST", body: { agent, id } });
    assert.ok(deniedSwitch.status >= 400, "跨用户切换 " + agent + " 会话应被拒绝，实际 " + deniedSwitch.status);
    const own = await api(gw.base, "alice-token", "/api/history/session?agent=" + ownAgent + "&id=" + encodeURIComponent(ownId));
    assert.equal(own.status, 200, "应能读取自己的 " + ownAgent + " 会话: " + own.text);
  }

  // 用户之间智能体选择互不影响
  const pickA2 = await api(gw.base, "alice-token", "/api/agent", { method: "POST", body: { agent: "fakecli2" } });
  assert.equal(pickA2.status, 200, pickA2.text);
  const bobState = await api(gw.base, "bob-token", "/api/status");
  assert.notEqual(bobState.json.agent, "fakecli2", "Alice 选择智能体不应影响 Bob: " + JSON.stringify(bobState.json));
  await api(gw.base, "bob-token", "/api/agent", { method: "POST", body: { agent: "fakecli" } });
  const aliceState = await api(gw.base, "alice-token", "/api/status");
  assert.equal(aliceState.json.agent, "fakecli2", "Bob 选择智能体不应影响 Alice: " + JSON.stringify(aliceState.json));

  // 群聊成员配置按用户隔离
  const gA = await api(gw.base, "alice-token", "/api/groups/members", { method: "POST", body: { members: [{ agentId: "fakecli" }], shareContext: true } });
  assert.equal(gA.status, 200, gA.text);
  assert.equal(gA.json.members.length, 1);
  const gB = await api(gw.base, "bob-token", "/api/groups");
  assert.equal(gB.status, 200, gB.text);
  assert.equal(gB.json.members.length, 0, "Bob 不应看到 Alice 的群聊成员: " + JSON.stringify(gB.json));

  // 并发：两个用户同时对话
  const [pA, pB] = await Promise.all([
    api(gw.base, "alice-token", "/api/command", { method: "POST", body: { type: "prompt", message: "alice-concurrent-msg" } }),
    api(gw.base, "bob-token", "/api/command", { method: "POST", body: { type: "prompt", message: "bob-concurrent-msg" } }),
  ]);
  assert.equal(pA.json.success, true, JSON.stringify(pA.json));
  assert.equal(pB.json.success, true, JSON.stringify(pB.json));
  const [mA, mB] = await Promise.all([
    waitFor(async () => {
      const list = await getMessages(gw.base, "alice-token");
      return assistantText(list).includes("FAKE_REPLY:alice-concurrent-msg") ? list : null;
    }, 10000),
    waitFor(async () => {
      const list = await getMessages(gw.base, "bob-token");
      return assistantText(list).includes("FAKE_REPLY:bob-concurrent-msg") ? list : null;
    }, 10000),
  ]);
  assert.ok(!assistantText(mA).includes("bob-concurrent-msg"), "Alice 历史不应出现 Bob 的消息");
  assert.ok(!assistantText(mB).includes("alice-concurrent-msg"), "Bob 历史不应出现 Alice 的消息");

  // 并发请求压力
  const statuses = await Promise.all(Array.from({ length: 12 }, (_, i) => api(gw.base, i % 2 ? "alice-token" : "bob-token", "/api/status")));
  for (const s of statuses) assert.equal(s.status, 200);

  // 空闲回收：等待 worker 退出，再请求应自动重启
  await waitFor(async () => {
    const h = await api(gw.base, "", "/health");
    return h.json.workers === 0;
  }, 16000, 300);
  const afterIdle = await waitFor(async () => {
    const s = await api(gw.base, "alice-token", "/api/status");
    return s.status === 200 ? s : null;
  }, 15000);
  assert.equal(afterIdle.json.ok, true);
  // 退出登录应清除 HttpOnly Cookie
  const logout = await api(gw.base, "", "/api/logout", { method: "POST" });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie") || "", /Max-Age=0/i);
});

/* ============================ 3. 远程智能体 ============================ */

test("远程智能体：agent-web 协议、OpenAI 协议与探测失败回退", async (t) => {
  const tmpB = tmpDir("agent-web-remote-b-");
  const tmpA = tmpDir("agent-web-remote-a-");
  fs.mkdirSync(path.join(tmpB, "ws"), { recursive: true });
  fs.mkdirSync(path.join(tmpA, "ws"), { recursive: true });
  const tokenB = "b-token";
  const tokenA = "a-token";

  // 被调用的远端 agent-web（B）
  const serverB = await startProcess("agent-web.mjs", {
    AGENT_WEB_CWD: path.join(tmpB, "ws"),
    AGENT_WEB_TOKEN: tokenB,
    AGENT_WEB_AGENTS: JSON.stringify([
      fakeSpec("fakecli", { env: ["FAKE_DELAY_MS=50"] }),
      fakeSpec("filecli", { args: [FAKE_FILE_AGENT, "--prompt", "{{prompt}}"], env: ["FAKE_DELAY_MS=30"] }),
    ]),
    AGENT_WEB_STATE: path.join(tmpB, "state.json"),
    AGENT_WEB_HISTORY_DIR: path.join(tmpB, "history"),
    AGENT_WEB_SCAN_MS: "0",
    AGENT_WEB_MDNS: "0",
  });
  t.after(() => {
    serverB.stop();
  });

  // 模拟 OpenAI 兼容服务
  const openaiHits = [];
  const mockOpenAI = http.createServer(async (req, res) => {
    openaiHits.push(req.method + " " + req.url + " " + (req.headers.authorization || ""));
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model" }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let body = "";
      for await (const c of req) body += c;
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* ignore */ }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      const pieces = ["Mock ", "reply ", "for " + ((parsed.messages || []).slice(-1)[0] || {}).content];
      let i = 0;
      const tick = () => {
        if (i < pieces.length) {
          res.write("data: " + JSON.stringify({ choices: [{ delta: { content: pieces[i++] } }] }) + "\n\n");
          setTimeout(tick, 20);
        } else {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      };
      tick();
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => mockOpenAI.listen(0, "127.0.0.1", resolve));
  const mockUrl = "http://127.0.0.1:" + mockOpenAI.address().port;
  t.after(() => { try { mockOpenAI.close(); } catch { /* ignore */ } });

  // 发起调用的本机 agent-web（A）
  const remoteSpecs = [
    {
      id: "remote-fake",
      name: "Remote Fake",
      kind: "remote",
      protocol: "agent-web",
      url: serverB.base,
      token: tokenB,
      remote_agent: "fakecli",
      models: [{ id: "default", label: "远端默认", default: true }],
      timeout_seconds: 30,
    },
    {
      id: "remote-openai",
      name: "Remote OpenAI",
      kind: "remote",
      protocol: "openai",
      url: mockUrl,
      token: "sk-test",
      model: "mock-model",
      models: [{ id: "mock-model", label: "mock-model", default: true }],
      timeout_seconds: 30,
    },
    {
      id: "remote-file",
      name: "Remote File Agent",
      kind: "remote",
      protocol: "agent-web",
      url: serverB.base,
      token: tokenB,
      remote_agent: "filecli",
      models: [{ id: "default", label: "远端默认", default: true }],
      timeout_seconds: 30,
    },
    {
      id: "remote-down",
      name: "Remote Down",
      kind: "remote",
      protocol: "agent-web",
      url: "http://127.0.0.1:1",
      remote_agent: "fakecli",
      timeout_seconds: 5,
    },
  ];
  const serverA = await startProcess("agent-web.mjs", {
    AGENT_WEB_CWD: path.join(tmpA, "ws"),
    AGENT_WEB_TOKEN: tokenA,
    AGENT_WEB_AGENTS: JSON.stringify(remoteSpecs),
    AGENT_WEB_STATE: path.join(tmpA, "state.json"),
    AGENT_WEB_HISTORY_DIR: path.join(tmpA, "history"),
    AGENT_WEB_SCAN_MS: "0",
    AGENT_WEB_MDNS: "0",
  });
  t.after(() => {
    serverA.stop();
    try { fs.rmSync(tmpA, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(tmpB, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // 探测
  const agentsRes = await waitFor(async () => {
    const r = await api(serverA.base, tokenA, "/api/agents?refresh=1");
    if (r.status !== 200) return null;
    const ids = (r.json.agents || []).map((a) => a.id);
    return ids.includes("remote-fake") && ids.includes("remote-openai") && ids.includes("remote-down") ? r : null;
  }, 15000);
  const agents = agentsRes.json.agents;
  const remoteFake = agents.find((a) => a.id === "remote-fake");
  assert.equal(remoteFake.available, true);
  assert.equal(remoteFake.kind, "remote");
  assert.ok(remoteFake.models.length >= 1);
  const remoteOpenai = agents.find((a) => a.id === "remote-openai");
  assert.equal(remoteOpenai.available, true);
  const remoteDown = agents.find((a) => a.id === "remote-down");
  assert.equal(remoteDown.available, true, "探测失败也应标记可用以便重试");
  assert.ok(remoteDown.models.length >= 1, "探测失败应回退默认模型");
  assert.ok(remoteDown.probeError, "应暴露探测错误");

  // 远程 agent-web 对话
  let pick = await api(serverA.base, tokenA, "/api/agent", { method: "POST", body: { agent: "remote-fake" } });
  assert.equal(pick.json.ok, true, JSON.stringify(pick.json));
  const sseA = await openSse(serverA.base, tokenA);
  const prompt1 = await api(serverA.base, tokenA, "/api/command", { method: "POST", body: { type: "prompt", message: "via-remote" } });
  assert.equal(prompt1.json.success, true, JSON.stringify(prompt1.json));
  await sseA.waitFor((m) => m.kind === "pi" && m.record && m.record.type === "agent_settled", 12000);
  const msgsA = await waitFor(async () => {
    const list = await getMessages(serverA.base, tokenA);
    return assistantText(list).includes("FAKE_REPLY:via-remote") ? list : null;
  }, 8000);
  assert.match(assistantText(msgsA), /FAKE_REPLY:via-remote/);

  // 远端 B 的历史也记录了本次调用
  await api(serverB.base, tokenB, "/api/agent", { method: "POST", body: { agent: "fakecli" } });
  const msgsB = await waitFor(async () => {
    const list = await getMessages(serverB.base, tokenB);
    return assistantText(list).includes("FAKE_REPLY:via-remote") ? list : null;
  }, 8000);
  assert.match(assistantText(msgsB), /FAKE_REPLY:via-remote/);

  // 直接调用远程协议端点
  const directRes = await fetch(serverB.base + "/api/remote/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + tokenB, Accept: "text/event-stream" },
    body: JSON.stringify({ agent: "fakecli", message: "direct-remote" }),
  });
  assert.equal(directRes.status, 200);
  const directText = await directRes.text();
  assert.match(directText, /"type":"record"/);
  assert.match(directText, /FAKE_REPLY:direct-remote/);
  assert.match(directText, /"type":"done"/);

  // 远程 OpenAI 协议对话
  pick = await api(serverA.base, tokenA, "/api/agent", { method: "POST", body: { agent: "remote-openai" } });
  assert.equal(pick.json.ok, true, JSON.stringify(pick.json));
  const prompt2 = await api(serverA.base, tokenA, "/api/command", { method: "POST", body: { type: "prompt", message: "openai-hi" } });
  assert.equal(prompt2.json.success, true, JSON.stringify(prompt2.json));
  const msgsOpenai = await waitFor(async () => {
    const list = await getMessages(serverA.base, tokenA);
    return assistantText(list).includes("Mock reply for openai-hi") ? list : null;
  }, 10000);
  assert.match(assistantText(msgsOpenai), /Mock reply for openai-hi/);
  assert.ok(openaiHits.some((h) => h.startsWith("POST /v1/chat/completions")), "应调用 OpenAI 兼容接口");
  assert.ok(openaiHits.some((h) => h.includes("Bearer sk-test")), "应携带 Bearer 令牌");

  // 远程智能体生成的文件：回传到本地用户工作区，并在回复中带内嵌渲染块与文件链接
  pick = await api(serverA.base, tokenA, "/api/agent", { method: "POST", body: { agent: "remote-file" } });
  assert.equal(pick.json.ok, true, JSON.stringify(pick.json));
  const promptFiles = await api(serverA.base, tokenA, "/api/command", { method: "POST", body: { type: "prompt", message: "generate-files" } });
  assert.equal(promptFiles.json.success, true, JSON.stringify(promptFiles.json));
  const msgsFiles = await waitFor(async () => {
    const list = await getMessages(serverA.base, tokenA);
    const last = list.filter((m) => m.role === "assistant").pop();
    const txt = assistantText([last]);
    return txt.includes("FILE_REPLY:generate-files") && txt.includes("remote-files/remote-file/out/report.md") ? list : null;
  }, 12000);
  const lastAssistant = msgsFiles.filter((m) => m.role === "assistant").pop();
  const blocks = Array.isArray(lastAssistant.content) ? lastAssistant.content : [];
  const pngBlock = blocks.find((b) => b && b.type === "image" && /remote-files\/remote-file\/chart\.png$/.test(String(b.path || "")));
  assert.ok(pngBlock, "回复中应包含图片渲染块: " + JSON.stringify(blocks));
  const linkBlock = blocks.find((b) => b && b.type === "text" && String(b.text || "").includes("remote-files/remote-file/out/report.md"));
  assert.ok(linkBlock, "回复中应包含保存文件的链接块: " + JSON.stringify(blocks));
  const localPng = path.join(tmpA, "ws", "remote-files", "remote-file", "chart.png");
  const localMd = path.join(tmpA, "ws", "remote-files", "remote-file", "out", "report.md");
  assert.ok(fs.existsSync(localPng), "图片应回传到本地工作区: " + localPng);
  assert.ok(fs.existsSync(localMd), "Markdown 应回传到本地工作区: " + localMd);
  assert.equal(fs.readFileSync(localMd, "utf8"), "# 远程报告\n\n由远程智能体生成\n");
  assert.ok(fs.readFileSync(localPng).length > 0);
  // 本地可通过文件/预览接口读取
  const rawRes = await fetch(serverA.base + "/api/file/raw?path=" + encodeURIComponent("remote-files/remote-file/chart.png") + "&token=" + tokenA);
  assert.equal(rawRes.status, 200);
  const rawBuf = Buffer.from(await rawRes.arrayBuffer());
  assert.equal(rawBuf.length, fs.statSync(localPng).size);
  const fileMeta = await api(serverA.base, tokenA, "/api/file?path=" + encodeURIComponent("remote-files/remote-file/out/report.md"));
  assert.equal(fileMeta.status, 200, fileMeta.text);
  assert.match(fileMeta.json.content || "", /远程报告/);
  await sseA.close();
});

/* ============================ 4. 群聊 ============================ */

test("群聊：顺序/并行发言、共享上下文、@定向、失败继续与历史存档", async (t) => {
  const tmp = tmpDir("agent-web-group-");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const token = "group-token-123";
  const specs = [
    fakeSpec("fakecli", { env: ["FAKE_DELAY_MS=60"] }),
    fakeSpec("fakecli2", { env: ["FAKE_DELAY_MS=60"] }),
    fakeSpec("failcli", { args: [FAKE_FAIL, "--prompt", "{{prompt}}"], env: [] }),
  ];
  const server = await startProcess("agent-web.mjs", {
    AGENT_WEB_CWD: ws,
    AGENT_WEB_TOKEN: token,
    AGENT_WEB_AGENTS: JSON.stringify(specs),
    AGENT_WEB_STATE: path.join(tmp, "state.json"),
    AGENT_WEB_HISTORY_DIR: path.join(tmp, "history"),
    AGENT_WEB_SCAN_MS: "0",
    AGENT_WEB_MDNS: "0",
  });
  t.after(() => {
    server.stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // 初始为空
  let r = await api(server.base, token, "/api/groups");
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.members.length, 0);
  assert.equal(r.json.mode, "sequential");

  // 保存群聊成员（不指定模型时使用智能体默认模型）
  r = await api(server.base, token, "/api/groups/members", {
    method: "POST",
    body: {
      members: [{ agentId: "fakecli" }, { agentId: "fakecli2" }, { agentId: "failcli" }],
      shareContext: true,
      mode: "sequential",
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.members.length, 3);
  assert.equal(r.json.mode, "sequential");
  assert.ok(r.json.members[0].model && r.json.members[0].model.id, "应默认选中成员默认模型: " + JSON.stringify(r.json.members[0]));

  const sse = await openSse(server.base, token);

  // 顺序发言 + 共享上下文 + 某成员失败不中断
  let p = await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "prompt", message: "hello-group" } });
  assert.equal(p.status, 200, p.text);
  assert.equal(p.json.ok, true);
  assert.equal(p.json.mode, "sequential");
  assert.deepEqual(p.json.targets, ["fakecli", "fakecli2", "failcli"]);
  const sessionId = p.json.sessionId;
  assert.ok(sessionId);
  await sse.waitFor((m) => m.kind === "group" && m.record && m.record.type === "group_done", 15000);
  let gmsgs = sse.events.filter((m) => m.kind === "group" && m.record && m.record.type === "group_message").map((m) => m.record.message);
  assert.equal(gmsgs.length, 3, "三个成员都应有结果: " + JSON.stringify(gmsgs));
  assert.equal(gmsgs[0].agentId, "fakecli");
  assert.equal(gmsgs[1].agentId, "fakecli2");
  assert.equal(gmsgs[2].agentId, "failcli");
  const text0 = assistantText([gmsgs[0]]);
  const text1 = assistantText([gmsgs[1]]);
  assert.match(text0, /hello-group/);
  assert.ok((text1.match(/FAKE_REPLY:/g) || []).length >= 2, "顺序发言时后一个成员应能看到前一个成员的回复: " + text1.slice(0, 300));
  assert.ok(gmsgs[2].errorMessage, "失败成员应带错误信息");
  assert.ok(gmsgs[2].agentId === "failcli");

  // 会话记录与历史列表合并展示
  r = await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "get_messages" } });
  assert.equal(r.json.data.messages.length, 4, "1 条用户消息 + 3 条成员回复");
  assert.equal(r.json.data.messages[0].role, "user");
  const hist = await api(server.base, token, "/api/history/sessions");
  assert.equal(hist.status, 200, hist.text);
  const hit = (hist.json.sessions || []).find((s) => s.agent === "group" && s.id === sessionId);
  assert.ok(hit, "历史列表应包含群聊会话: " + JSON.stringify((hist.json.sessions || []).slice(0, 5)));
  assert.equal(hit.type, "group");
  assert.ok(Array.isArray(hit.memberNames) && hit.memberNames.length >= 2);
  const hd = await api(server.base, token, "/api/history/session?agent=group&id=" + encodeURIComponent(sessionId));
  assert.equal(hd.status, 200, hd.text);
  assert.equal(hd.json.session.messages.length, 4);
  const sw = await api(server.base, token, "/api/history/switch", { method: "POST", body: { agent: "group", id: sessionId } });
  assert.equal(sw.status, 200, sw.text);
  assert.equal(sw.json.ok, true);

  // 新建群聊会话
  r = await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "new_session" } });
  assert.equal(r.status, 200, r.text);
  r = await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "get_messages" } });
  assert.equal(r.json.data.messages.length, 0);

  // @定向：只让指定成员回答（支持消息中间 @、显示名可含空格）
  const beforeAt = sse.events.length;
  p = await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "prompt", message: "请 @Fake fakecli2 你怎么看" } });
  assert.equal(p.status, 200, p.text);
  assert.deepEqual(p.json.targets, ["fakecli2"], "@定向应只命中 fakecli2: " + JSON.stringify(p.json.targets));
  await sse.waitFor((m) => m.kind === "group" && m.record && m.record.type === "group_done" && sse.events.indexOf(m) >= beforeAt, 15000);
  r = await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "get_messages" } });
  assert.equal(r.json.data.messages.length, 2, "用户消息 + 1 条定向回复");
  assert.equal(r.json.data.messages[1].agentId, "fakecli2");
  assert.match(assistantText([r.json.data.messages[1]]), /你怎么看/);
  assert.ok(!assistantText([r.json.data.messages[1]]).includes("@Fake fakecli2"), "发送给成员的提示应移除 @成员 标记");

  // 并行发言：新会话内各成员同时回复，互不包含本轮对方回复
  await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "new_session" } });
  r = await api(server.base, token, "/api/groups/members", {
    method: "POST",
    body: { members: [{ agentId: "fakecli" }, { agentId: "fakecli2" }], shareContext: true, mode: "parallel" },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.mode, "parallel");
  const beforePar = sse.events.length;
  p = await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "prompt", message: "parallel-hello" } });
  assert.equal(p.status, 200, p.text);
  assert.equal(p.json.mode, "parallel");
  assert.deepEqual(p.json.targets, ["fakecli", "fakecli2"]);
  await sse.waitFor((m) => m.kind === "group" && m.record && m.record.type === "group_done" && sse.events.indexOf(m) >= beforePar, 15000);
  const parMsgs = sse.events.slice(beforePar).filter((m) => m.kind === "group" && m.record && m.record.type === "group_message").map((m) => m.record.message);
  assert.equal(parMsgs.length, 2, "并行应有两个成员回复: " + JSON.stringify(parMsgs));
  for (const msg of parMsgs) {
    const txt = assistantText([msg]);
    assert.match(txt, /parallel-hello/);
    assert.equal((txt.match(/FAKE_REPLY:/g) || []).length, 1, "并行模式下本轮回复不应包含其他成员的本轮回复: " + txt.slice(0, 300));
  }

  // @ 未选中的可用智能体：本轮临时加入回答（不改变已选成员配置）
  await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "new_session" } });
  r = await api(server.base, token, "/api/groups/members", { method: "POST", body: { members: [{ agentId: "fakecli" }], shareContext: true, mode: "sequential" } });
  assert.equal(r.status, 200, r.text);
  const beforeUnselected = sse.events.length;
  p = await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "prompt", message: "@fakecli2 未选中也能回答" } });
  assert.equal(p.status, 200, p.text);
  assert.deepEqual(p.json.targets, ["fakecli2"], "@ 未选中的智能体应在本轮临时加入: " + JSON.stringify(p.json.targets));
  await sse.waitFor((m) => m.kind === "group" && m.record && m.record.type === "group_done" && sse.events.indexOf(m) >= beforeUnselected, 15000);
  r = await api(server.base, token, "/api/group/command", { method: "POST", body: { type: "get_messages" } });
  assert.equal(r.json.data.messages.length, 2, "用户消息 + 1 条 @ 临时成员回复");
  assert.equal(r.json.data.messages[1].agentId, "fakecli2");
  assert.match(assistantText([r.json.data.messages[1]]), /未选中也能回答/);
  const membersAfter = await api(server.base, token, "/api/groups");
  assert.deepEqual(membersAfter.json.members.map((m) => m.agentId), ["fakecli"], "临时 @ 不应改变已保存的群聊成员");
  await sse.close();
});

/* ============================ 5. WorkBuddy Code CLI ============================ */

test("WorkBuddy Code CLI：内置识别、Claude 兼容流式调用、会话续接与历史发现", async (t) => {
  const tmp = tmpDir("agent-web-workbuddy-");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const wbHome = path.join(tmp, "workbuddy-home");
  const logFile = path.join(tmp, "wb-log.jsonl");
  if (process.platform === "win32") {
    fs.writeFileSync(
      path.join(binDir, "codebuddy.cmd"),
      `@echo off\r\n"${process.execPath}" "${FAKE_WORKBUDDY}" %*\r\n`
    );
  } else {
    const shim = path.join(binDir, "codebuddy");
    fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_WORKBUDDY}" "$@"\n`, { mode: 0o755 });
  }
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
  const env = {
    AGENT_WEB_CWD: ws,
    AGENT_WEB_TOKEN: "wb-token",
    AGENT_WEB_STATE: path.join(tmp, "state.json"),
    AGENT_WEB_HISTORY_DIR: path.join(tmp, "history"),
    AGENT_WEB_SCAN_MS: "0",
    AGENT_WEB_MDNS: "0",
    WORKBUDDY_CONFIG_DIR: wbHome,
    FAKE_WB_LOG: logFile,
  };
  env[pathKey] = binDir + path.delimiter + (process.env[pathKey] || "");
  const token = "wb-token";
  const server = await startProcess("agent-web.mjs", env);
  t.after(() => {
    server.stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // 自动探测：内置 WorkBuddy Code（命令 codebuddy）
  const agentsRes = await api(server.base, token, "/api/agents?refresh=1");
  assert.equal(agentsRes.status, 200, agentsRes.text);
  const wb = (agentsRes.json.agents || []).find((a) => a.id === "workbuddy");
  assert.ok(wb, "应自动探测到内置 WorkBuddy Code: " + JSON.stringify((agentsRes.json.agents || []).map((a) => a.id)));
  assert.equal(wb.name, "WorkBuddy Code");
  assert.equal(wb.available, true);
  assert.match(wb.bin || "", /codebuddy(\.cmd)?$/i);
  assert.ok(Array.isArray(wb.models) && wb.models.some((m) => m.id === "default"));
  assert.match(wb.version || "", /WorkBuddy Code CLI/);

  const pick = await api(server.base, token, "/api/agent", { method: "POST", body: { agent: "workbuddy" } });
  assert.equal(pick.status, 200, pick.text);
  assert.equal(pick.json.ok, true);

  const sse = await openSse(server.base, token);
  const p1 = await api(server.base, token, "/api/command", { method: "POST", body: { type: "prompt", message: "hello-workbuddy" } });
  assert.equal(p1.status, 200, p1.text);
  assert.equal(p1.json.success, true, JSON.stringify(p1.json));
  await sse.waitFor((m) => m.kind === "pi" && m.record && m.record.type === "agent_settled", 12000);
  const msgs1 = await waitFor(async () => {
    const list = await getMessages(server.base, token);
    return assistantText(list).includes("WORKBUDDY_REPLY:hello-workbuddy") ? list : null;
  }, 8000);
  assert.match(assistantText(msgs1), /WORKBUDDY_REPLY:hello-workbuddy/);

  const logLines = () => fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const first = logLines()[0];
  assert.ok(first, "fake codebuddy 应被调用");
  assert.equal(first.prompt, "hello-workbuddy");
  assert.ok(first.args.includes("-p"));
  assert.ok(first.args.includes("--output-format") && first.args.includes("stream-json"));
  assert.ok(first.args.includes("--verbose"));
  assert.ok(first.args.includes("--dangerously-skip-permissions"));
  assert.ok(first.args.includes("--include-partial-messages"));
  const sidIdx = first.args.indexOf("--session-id");
  assert.ok(sidIdx >= 0 && first.args[sidIdx + 1], "首次调用应带 --session-id: " + JSON.stringify(first.args));
  const sessionId = first.args[sidIdx + 1];

  // 同一会话第二次调用：使用 --resume 续接
  const beforeSecond = sse.events.length;
  const p2 = await api(server.base, token, "/api/command", { method: "POST", body: { type: "prompt", message: "second-workbuddy" } });
  assert.equal(p2.json.success, true, JSON.stringify(p2.json));
  await sse.waitFor((m) => m.kind === "pi" && m.record && m.record.type === "agent_settled" && sse.events.indexOf(m) >= beforeSecond, 12000);
  const lines = logLines();
  assert.equal(lines.length, 2, "应有两次调用日志");
  const second = lines[1];
  const rIdx = second.args.indexOf("--resume");
  assert.ok(rIdx >= 0 && second.args[rIdx + 1] === sessionId, "第二次调用应以 --resume 续接同一会话: " + JSON.stringify(second.args));
  assert.ok(!second.args.includes("--session-id"));

  // 历史会话：从 WorkBuddy 配置目录（~/.workbuddy/projects/<encoded-cwd>/*.jsonl）自动发现
  const hist = await waitFor(async () => {
    const r = await api(server.base, token, "/api/history/sessions");
    if (r.status !== 200) return null;
    const hit = (r.json.sessions || []).find((s) => s.agent === "workbuddy" && s.id === sessionId);
    return hit ? r : null;
  }, 8000);
  assert.ok(hist, "历史列表应包含 WorkBuddy 原生会话");
  const detail = await api(server.base, token, "/api/history/session?agent=workbuddy&id=" + encodeURIComponent(sessionId));
  assert.equal(detail.status, 200, detail.text);
  assert.match(assistantText(detail.json.session.messages || []), /WORKBUDDY_REPLY:hello-workbuddy/);
  await sse.close();
});
