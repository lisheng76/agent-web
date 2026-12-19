#!/usr/bin/env node
// 测试用：模拟 WorkBuddy Code CLI（codebuddy，Claude Code 兼容 stream-json 协议）。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("WorkBuddy Code CLI 9.9.9-fake");
  process.exit(0);
}
if (args.includes("--help")) {
  console.log(
    [
      "Usage: codebuddy [options]",
      "  -p, --print                          Print response and exit",
      "  --output-format <format>             text | json | stream-json",
      "  --include-partial-messages           Output raw SSE incremental messages",
      "  -y, --dangerously-skip-permissions   Bypass permission prompts",
      "  --session-id <uuid>                  Use a specific session id",
      "  --resume <session-id>                Resume a previous session",
      "  --model <model>                      Model to use",
    ].join("\n")
  );
  process.exit(0);
}

let prompt = "";
if (!process.stdin.isTTY) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  prompt = Buffer.concat(chunks).toString("utf8");
}
prompt = prompt.replace(/\r?\n$/, "");

let sid = "";
for (let i = 0; i < args.length; i++) {
  if ((args[i] === "--session-id" || args[i] === "--resume") && args[i + 1]) sid = args[i + 1];
}
if (!sid) sid = crypto.randomUUID();

if (process.env.FAKE_WB_LOG) {
  try {
    fs.appendFileSync(process.env.FAKE_WB_LOG, JSON.stringify({ args, prompt }) + "\n");
  } catch {
    /* ignore */
  }
}

const reply = "WORKBUDDY_REPLY:" + prompt;

// 模拟 WorkBuddy/CodeBuddy 原生会话存档（~/.workbuddy/projects/<encoded-cwd>/<sessionId>.jsonl，Claude 格式）
try {
  const home = process.env.WORKBUDDY_CONFIG_DIR;
  if (home) {
    const cwd = process.cwd();
    const dir = path.join(home, "projects", path.resolve(cwd).replace(/[:\\/]/g, "-"));
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    const lines = [
      JSON.stringify({
        type: "user",
        sessionId: sid,
        cwd,
        timestamp: now,
        message: { role: "user", content: prompt },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        cwd,
        timestamp: now,
        message: { role: "assistant", content: [{ type: "text", text: reply }] },
      }),
    ];
    fs.appendFileSync(path.join(dir, sid + ".jsonl"), lines.join("\n") + "\n");
  }
} catch {
  /* ignore */
}

console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid, cwd: process.cwd(), model: "fake" }));
if (args.includes("--include-partial-messages")) {
  const mid = Math.floor(reply.length / 2);
  console.log(JSON.stringify({ type: "stream_event", session_id: sid, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } }));
  console.log(JSON.stringify({ type: "stream_event", session_id: sid, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply.slice(0, mid) } } }));
  console.log(JSON.stringify({ type: "stream_event", session_id: sid, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply.slice(mid) } } }));
  console.log(JSON.stringify({ type: "stream_event", session_id: sid, event: { type: "content_block_stop", index: 0 } }));
}
console.log(JSON.stringify({ type: "assistant", session_id: sid, message: { role: "assistant", content: [{ type: "text", text: reply }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: reply, session_id: sid }));
process.exit(0);
