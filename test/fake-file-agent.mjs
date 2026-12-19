#!/usr/bin/env node
// 测试用：在自身工作目录生成图片与 Markdown 文件的假 CLI 智能体。
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("fake-file-agent 1.0.0");
  process.exit(0);
}
if (args.includes("--help")) {
  console.log("usage: fake-file-agent --prompt <text>");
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
const cwd = process.cwd();
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);
fs.writeFileSync(path.join(cwd, "chart.png"), png);
fs.mkdirSync(path.join(cwd, "out"), { recursive: true });
fs.writeFileSync(path.join(cwd, "out", "report.md"), "# 远程报告\n\n由远程智能体生成\n");
const delay = Math.max(0, Number(process.env.FAKE_DELAY_MS || 30));
setTimeout(() => {
  console.log("FILE_REPLY:" + prompt);
  process.exit(0);
}, delay);
