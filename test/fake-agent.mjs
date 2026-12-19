#!/usr/bin/env node
// 测试用假 CLI 智能体：支持 --version / --help 与 --prompt 或 stdin 输入。
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("fake-agent 1.0.0");
  process.exit(0);
}
if (args.includes("--help")) {
  console.log("usage: fake-agent --prompt <text>\n--include-partial-messages --session-id --resume");
  process.exit(0);
}
let prompt = "";
const idx = args.indexOf("--prompt");
if (idx >= 0) {
  prompt = args[idx + 1] || "";
  const at = prompt.indexOf("{{prompt}}");
  if (at === 0) prompt = "";
}
if (!prompt && !process.stdin.isTTY) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  prompt = Buffer.concat(chunks).toString("utf8").trim();
}
const delay = Math.max(0, Number(process.env.FAKE_DELAY_MS || 30));
const reply = "FAKE_REPLY:" + prompt;
const mid = Math.max(1, Math.floor(reply.length / 2));
setTimeout(() => {
  process.stdout.write(reply.slice(0, mid));
  setTimeout(() => {
    process.stdout.write(reply.slice(mid) + "\n");
    process.exit(0);
  }, delay);
}, delay);
