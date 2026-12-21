# 更新日志

## v2.3.3（2026-12-21）

### 新增
- 内置 **Prime Agent CLI**（`prime-agent`，RLM Harness）自动识别与调用：
  - 新增内置规格 `prime-agent`（名称 Prime Agent），自动探测 PATH 中的 `prime-agent` / `prime-agent.cmd`，通过 `--version` 展示版本；
  - 使用 `prime-agent --mode json --offline`，提示词通过 stdin 传入，读取 Pi 兼容 NDJSON 事件流；
  - 新增事件解析：`session`（记录会话 ID）、`message_update`（`thinking_delta` / `text_delta` 流式增量）、`tool_execution_start` / `tool_execution_end`、`message_end` 兜底；
  - 会话续接：后续轮次通过 `--resume {{session_id}}` 恢复 Prime Agent 会话；
  - README 支持智能体表格与特性说明同步补充 Prime Agent。

### 优化（手机端群聊界面）
- 顶部状态圆点群聊时随 `GROUP_RUNNING` 变色/脉冲（与单聊一致），单聊/群聊切换时同步刷新；
- 手机端群聊成员列表更紧凑：成员芯片缩小头像/字号/间距并自动换行；
- 手机端群聊设置按钮（⚙）移到「群聊」按钮右侧，成员芯片紧接其后依次排列，并恢复显示成员全称与发言序号 `#N`。

### 验证
- 本机 `prime-agent` 0.10.10 被自动发现：`/api/agents` 返回 `prime-agent | Prime Agent | available=true`；
- 单聊流式思考/文本、第二轮 `--resume` 会话续接以及群聊成员回复均正常；
- 手机端长群聊提示词（12623 字符）测试 OpenCode / Gemini CLI / DeepSeek Harness 均正常回复；
- 集成测试 5/5 通过。

## v2.3.2（2026-12-21）

### 变更（换用命令行提示词长度预算方案）
- 回退 v2.3.1 的 CLI 调用方式改动（不再修改 Gemini CLI / DeepSeek Harness 的 `promptVia`，不再把 OpenCode 长提示词改走 stdin，也不再解析 Windows `.cmd` 垫片），恢复原有命令行参数调用方式；
- 改为在 Windows 上对**通过命令行参数接收提示词**的智能体（OpenCode V1、Gemini CLI、DeepSeek Harness 以及自定义 `prompt_via: "arg"` 的 CLI）实施提示词长度预算：
  - 新增 `WIN_CMD_PROMPT_MAX_CHARS = 6500` 与 `clampPromptText()`，保证拼接后的命令不超过 cmd.exe 的 8191 字符上限；
  - 群聊 `groupContextPrompt()` 支持按成员限制总长度：优先保留最新用户消息，历史上下文在剩余预算内从新到旧填充；
  - 单聊长提示词在传给命令行参数前同样做安全截断（界面和历史记录仍保留完整原文）。

### 验证
- 独立实例发送 12623 字符群聊长消息：OpenCode、Gemini CLI、DeepSeek Harness 均正常回复；
- 同一群聊第二轮测试三者均正常续接会话并回复；
- 集成测试 5/5 通过。

## v2.3.1（2026-12-21）

### 修复
- **Windows 群聊长提示词失败**：群聊共享上下文变长后（超过 cmd.exe 8191 字符命令行上限），通过 `.cmd` 包装器以命令行参数接收提示词的智能体（OpenCode、Gemini CLI、DeepSeek Harness）启动失败，显示 GBK 乱码（实际为 cmd.exe 的“命令行太长。”）：
  - `spawnCommand` 在 Windows 上优先解析 npm `.cmd` / `.bat` 垫片，直接启动底层 node 脚本或可执行文件，绕开 cmd.exe 命令行长度上限；
  - Gemini CLI 改为 `promptVia: "stdin"`（`-p ""` + stdin 传入提示词）；
  - DeepSeek Harness 改为 `promptVia: "stdin"`（`dsh headless` 从 stdin 读取任务）；
  - OpenCode V1 CLI 提示词超过 6000 字节时改由 stdin 传入，不再拼到 `-- <prompt>` 参数里。

### 验证
- 独立实例发送 12623 字符群聊长消息：OpenCode、Gemini CLI、DeepSeek Harness 均正常回复；
- 同一群聊第二轮测试三者均正常续接会话并回复。

## v2.3.0（2026-12-20）

### 新增
- 内置 **DeepSeek Harness CLI**（`@deepseek-ai/dsh`，命令 `dsh`）自动识别与调用：
  - 新增内置规格 `dsh`（名称 DeepSeek Harness），自动探测 PATH 中的 `dsh` / `dsh.cmd`，通过 `--version` 展示版本；
  - 使用 `dsh --profile headless --permission-mode danger-full-access --json {{prompt}}` 调用，读取 NDJSON 事件流；
  - 会话续接：首次运行从 `session` 事件保存 `sessionId`，后续轮次通过 `--session-id {{session_id}}` 恢复同一 DeepSeek Harness 会话；
  - 新增 dsh 事件解析：`session`、`thinking`、`tool_call`、`tool_result`（识别 `status: "error"` 与 `error` 字段标记工具失败）；
  - 说明：`dsh headless --json` 仅在步骤提交时投影 `thinking` / `text` 事件，属于步骤级事件流而非逐 token 流式。
- README 支持智能体表格与特性说明同步补充 DeepSeek Harness。

### 验证
- 本机 `dsh` 0.3.0-rc.4 被自动发现：`/api/agents` 返回 `dsh | DeepSeek Harness | available=true`；
- 通过 agent-web API 实测两轮对话，第二轮成功续接第一轮会话上下文。

## v2.2.0（2026-12-20）

### 新增
- 内置 **WorkBuddy Code CLI**（腾讯 CodeBuddy CLI，命令 `codebuddy`，npm 包 `@tencent-ai/codebuddy-code`）自动识别与调用：
  - 新增内置规格 `workbuddy`（名称 WorkBuddy Code），自动探测 PATH 中的 `codebuddy` / `codebuddy.cmd`，`--version` 展示版本；
  - 复用 Claude 兼容适配器：`-p --output-format stream-json --verbose --dangerously-skip-permissions`，探测 `--include-partial-messages` 开启逐字流式，支持 `--model`、`--session-id` 首次会话与 `--resume` 多轮续接；
  - 历史会话自动发现 `~/.workbuddy/projects/<encoded-cwd>/*.jsonl` 与 `~/.codebuddy/projects/...`（支持 `WORKBUDDY_CONFIG_DIR` / `WORKBUDDY_HOME` / `CODEBUDDY_CONFIG_DIR` / `CODEBUDDY_HOME`）；
  - 通用配置新增 `adapter: "claude"` 与 `skip_permissions: true` 字段（自定义配置保留 adapter 字段），流式能力探测按智能体 ID 独立缓存；
  - 前端历史列表显示名 `WorkBuddy Code`；已实测自动识别、流式调用（含中文 UTF-8）、`--resume` 续接与历史读取；
  - 新增 `test/fake-workbuddy.mjs` 及集成测试覆盖自动识别、流式调用、参数校验、`--resume` 续接与历史发现。
- README 支持智能体表格、自动发现列表与配置字段说明同步补充 WorkBuddy Code。

## v2.1.0（2026-12-19）

### 新增
- **远程智能体文件回传**：agent-web 远端协议在智能体执行前后对工作区做快照，对比出新生成/修改的文件（最多 6000 条扫描，过滤 `.git`、`node_modules`、缓存目录与符号链接），在 `done` 前发送 `{"type":"files","files":[{"path","size","mtimeMs"}]}`；调用方逐个从远端 `/api/file/raw` 下载并保存到当前用户工作区 `remote-files/<远程智能体ID>/<原相对路径>`（保留子目录），全部传输完成后才结束回复。
- **对话页面内渲染远程文件**：回传文件追加到助手消息内容块——图片（png/jpg/gif/webp/svg 等）/音频（mp3/wav 等）/视频（mp4/webm 等）直接内嵌为图片或播放器；HTML/PDF 生成 `/preview/...` 预览链接；其他文件生成可点击的工作区链接，并显示保存目录；历史会话重开与群聊远程成员同样生效。
- **远程文件限制配置**：`AGENT_WEB_REMOTE_MAX_FILES`（默认 32）、`AGENT_WEB_REMOTE_MAX_FILE_BYTES`（默认 32MB）、`AGENT_WEB_REMOTE_MAX_TOTAL_BYTES`（默认 64MB）；超限或传输失败在对话中提示。
- **@ 智能体列表增强**：群聊输入 `@` 弹出**全部可用智能体**（不只是已选成员）；已选标注 `群成员 #顺序`，未选标注 `未选中·@后加入`，支持按名称/ID 过滤、↑↓/Enter/Tab、Esc 与触屏点击；`@` 未选成员本轮临时加入回答且不修改已保存成员配置；未选择成员时也可直接 `@智能体` 对话。
- **@ 定向增强**：`@` 可出现在消息任意位置、可多个；支持显示名（含空格）或智能体 ID 匹配；发送给成员的提示会移除 `@成员` 标记。

### 优化与修复
- **群聊渲染与单聊完全统一**：抽出 `beginLiveRow / updateLiveFor / paintLiveFor` 通用流式渲染，群聊与单聊共用；思考过程折叠块、toolcall 块、富媒体节点复用、`tool_execution_*` 工具卡片、`toolResult`、`extension_ui_request`、`queue_update` 全部与单聊一致；最终消息复用 `renderMessage / assistantHtml` 并保留成员原始内容块（thinking / text / toolCall / 图片等）。
- **工具栏更紧凑**：群聊模式隐藏刷新按钮；智能体胶囊改为单行横向滚动（不再换行堆叠），高度 30px、头像 22px，间距与字号收紧；移动端「⚙ 设置」改为图标按钮，模式切换按钮更小，大幅减少顶栏纵向占用。
- **成员选择弹窗移动端优化**：固定底部保存栏（`group-foot`），内容区内部滚动，修复手机看不到保存按钮的问题；复选框/触控目标增大，新增已选数量与顺序提示，其他弹窗边距同步收紧。
- **健壮性**：修复远程运行复用时上一次文件块残留到下一次回复的问题；`finishExternalRun` 支持附加内容块（`extraBlocks`）。

### 测试
- 新增 `test/fake-file-agent.mjs` 生成 `chart.png` 与 `out/report.md`；远程智能体测试覆盖文件回传到本地工作区、内容校验、回复内含 `image` 渲染块与文件链接块、本地 `/api/file/raw` 与 `/api/file` 可读取。
- 群聊测试覆盖 @ 消息中间/含空格显示名/@ 未选中智能体临时加入且不改变已选配置。
- `node --test test/integration.test.mjs`：4 tests / 4 pass / 0 fail。

## v2.0.0（2026-12-19）

### 新增

- **多用户网关**（`agent-gateway.mjs`）：按 TOKEN / Cookie 鉴权，每用户懒启动独立 `agent-web.mjs` worker 进程（127.0.0.1 随机端口 + IPC 就绪握手），支持 `users.json`（token / tokenHash）、每用户工作区/状态/历史/智能体配置隔离、空闲回收、崩溃重启、并发上限与优雅退出。
- **多用户登录**：登录遮罩与 `POST /api/login`（HttpOnly Cookie）、`/api/me`、`/api/logout`、登录失败按 IP 限速；前端把旧的 `?token=` / sessionStorage 令牌自动兑换为 Cookie 并清理地址栏；预览页支持 Cookie 鉴权。
- **用户间数据隔离加固**：网关不透传用户表与网关级令牌；文件 API 边界检查（Windows 大小写不敏感 + realpath）；Pi / Codex / OpenCode / Claude / Gemini 原生历史按工作区 `cwd` 过滤，读取/切换会话强制校验归属；worker 数据目录与存档 0700/0600。
- **智能体群聊**：与单聊共用同一交流界面，顶部「单聊 / 群聊」切换；工具栏直接显示全部可用智能体图标胶囊，点击图标选中/取消成员；支持成员顺序发言与 **并行同时回答**、每成员单独模型（默认使用智能体默认模型）、上下文共享、`@成员` 定向（`@` 弹出全部可用智能体列表，支持键盘/触屏选择，未选中成员本轮临时加入）、成员失败不中断其他成员。
- **群聊历史**：群聊会话与单智能体会话合并显示在历史列表，可查看并切回继续对话。
- **群聊渲染与单聊一致**：思考过程折叠块、toolcall、富媒体流式复用、工具卡片、扩展 UI 请求、最终消息渲染均复用单聊同一套代码。
- **前端优化**：群聊成员设置弹窗移动端固定底部保存栏与滚动体；响应式适配手机。
- **自动化测试**：`test/integration.test.mjs` 覆盖单用户内核、多用户网关隔离/并发/空闲回收、远程智能体（agent-web / OpenAI 协议）、群聊（顺序/并行/@定向/失败继续/历史）；`npm test` 运行。

### 变更

- 依赖探测结果缓存 `bin` 绝对路径并暴露 `probeError`；空模型回退默认模型；新增 `POST /api/agents/test` 一键测试。
- 新增远程智能体支持（agent-web 远程协议 `POST /api/remote/prompt` 与 OpenAI 兼容协议）。
- README 与文档补充多用户网关、群聊章节；新增 `agents.example.json` 示例。

### 兼容

- 未配置 `AGENT_WEB_USERS_FILE` / `AGENT_WEB_USERS` 时保持单用户模式；旧 `PI_WEB_*` 环境变量、旧状态文件与历史目录、`x-pi-token` 请求头继续兼容。
