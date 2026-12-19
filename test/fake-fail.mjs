#!/usr/bin/env node
// 测试用：探测正常，但实际执行总是失败的假 CLI 智能体。
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("fake-fail 1.0.0");
  process.exit(0);
}
if (args.includes("--help")) {
  console.log("usage: fake-fail --prompt <text>");
  process.exit(0);
}
console.error("fake-fail: simulated failure");
process.exit(1);
