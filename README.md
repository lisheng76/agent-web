# agent-web

**单文件、零第三方依赖的多智能体网页控制台**：用浏览器访问本机或局域网里的 Pi、Codex、OpenCode 等智能体，同时提供工作区文件管理和网页预览。

> 原名 `pi-web`，现更名为 **agent-web**。旧的 `PI_WEB_*` 环境变量、`~/.pi-web-state.json` 状态文件和 `x-pi-token` 请求头仍然兼容（详见[环境变量](#环境变量)）。
>
> 源码：[agent-web.mjs](agent-web.mjs) · 详细设计：[docs/设计文档.md](docs/设计文档.md)

## 功能特性

- **多智能体**：自动探测 Pi、Codex、OpenCode 是否安装，读取各自可用模型并切换。
- **真正的流式输出**：文本、思考过程、工具调用都实时推送，所有支持的智能体均为逐字流式；接入约定见[接入新智能体](#接入新智能体)。
- **历史会话**：可查看所有已接入智能体的历史会话列表，点击标题即可切换并继续对话；运行中也可切换，原会话在后台继续运行，多个会话可同时运行。
- **所有接入的智能体都进历史列表**：Pi / Codex / OpenCode 有各自的会话读取器；以后新接入的智能体自动使用通用会话存档，无需额外适配。
- **交互式 UI 请求**：支持扩展发起的 `confirm`、`select`、`input`、`editor` 和 `notify`。
- **工作区文件管理**：目录浏览、面包屑导航、新建文件/目录、上传、删除、文本编辑、保存、重载。
- **多类型文件查看**：文本编辑、Markdown 预览、图片预览、PDF 打开/下载、二进制下载。
- **网页预览**：默认在当前文件区内嵌 `iframe` 运行，也可点「浏览器打开」在新窗口打开；自动改写 HTML/CSS 根路径资源，沙箱隔离，并对 `localStorage`/`sessionStorage` 提供内存兜底。
- **访问控制**：可选令牌（`AGENT_WEB_TOKEN`），支持查询参数、`Authorization: Bearer`、`X-Agent-Web-Token` 三种鉴权方式。
- **多会话恢复**：会话 ID、历史、当前智能体与模型选择写入状态文件，重启后恢复。
- **移动端适配**：响应式布局，手机端文件面板以抽屉形式打开。
- **局域网访问**：监听 `0.0.0.0` 时打印所有局域网 IPv4 地址，并提供 `agentweb.local`（兼容 `piweb.local`）mDNS 解析。
- **健壮性**：原子写入、工作区路径越界/符号链接逃逸防护、请求体与文件大小限制、SSE 心跳与重连、退出时清理子进程。

## 支持的智能体与流式输出

| 智能体 | 运行方式 | 流式输出 | 历史会话读取 | 备注 |
| --- | --- | --- | --- | --- |
| Pi | `pi --mode rpc`（JSONL RPC） | ✅ 文本、思考、工具实时 | ✅ `~/.pi/agent/sessions/` | 支持运行中继续输入（steer） |
| Codex | `codex app-server --stdio`（JSON-RPC） | ✅ `item/agentMessage/delta` 等增量通知 | ✅ `$CODEX_HOME/sessions/` | 旧版不支持 app-server 时自动回退 `codex exec --json`（整段输出） |
| OpenCode | 本地 `opencode serve` SSE 事件流 | ✅ 文本、思考、工具状态实时 | ✅ 本地服务会话列表 | 旧版（V1）回退 `opencode run --format json` |
| 以后接入的智能体 | 按约定实现增量输出 | 遵循接入约定即可 | 自动通过通用会话存档进入列表 | 见[接入新智能体](#接入新智能体) |

> 通用会话存档位于 `~/.agent-web-history/<agent>/<sessionId>.json`，凡是经由 agent-web 运行过的外部会话都会保存，是历史会话列表的兜底来源。

## 运行要求

| 项目 | 说明 |
| --- | --- |
| 运行时 | Node.js（建议 18+；当前验证版本 v24） |
| 依赖 | 无第三方 npm 依赖，仅使用 Node 内置模块 |
| 前端 | 单文件内嵌 HTML + CSS + 原生 JavaScript |
| 通信 | HTTP JSON API + Server-Sent Events（SSE） |
| 智能体 | 已安装并在 `PATH` 中（或通过环境变量指定可执行文件）的 Pi / Codex / OpenCode |
| 平台 | Linux / macOS / Windows；也适用于 Android Termux / proot Ubuntu |

## 快速开始

```bash
# 默认监听 http://127.0.0.1:8090
node agent-web.mjs

# 指定端口、监听地址和工作区
PORT=8090 HOST=127.0.0.1 AGENT_WEB_CWD=/path/to/workspace node agent-web.mjs

# 局域网访问（会打印本机与局域网地址）
PORT=8099 HOST=0.0.0.0 AGENT_WEB_CWD=/path/to/workspace node agent-web.mjs
```

启动示例：

```text
agent-web 已启动: http://127.0.0.1:8099
局域网访问: http://192.168.x.x:8099 (wlan0)
mDNS 地址: http://agentweb.local:8099 (需客户端支持 .local 解析)
```

### 开启访问令牌

```bash
AGENT_WEB_TOKEN=your-secret PORT=8099 HOST=0.0.0.0 node agent-web.mjs
```

打开 `http://127.0.0.1:8099/?token=your-secret`。前端会把令牌写入当前标签页的 `sessionStorage`，后续 API 和 SSE 请求自动携带。暴露到不可信网络时，建议同时使用 HTTPS 反向代理。

## 环境变量

`AGENT_WEB_*` 是新的变量名；带有旧前缀 `PI_WEB_*` 的变量仍然有效，若两者同时设置，`AGENT_WEB_*` 优先。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8090` | HTTP 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；局域网访问用 `0.0.0.0` |
| `AGENT_WEB_TOKEN` / `PI_WEB_TOKEN` | 空 | 访问令牌；为空时不鉴权 |
| `AGENT_WEB_CWD` / `PI_WEB_CWD` | 当前目录 | 工作区根目录，也是文件 API 和智能体进程的 `cwd` |
| `AGENT_WEB_STATE` / `PI_WEB_STATE` | `~/.agent-web-state.json` | 会话状态持久化文件；若旧文件 `~/.pi-web-state.json` 存在且新文件不存在，自动沿用旧文件 |
| `AGENT_WEB_HISTORY_DIR` / `PI_WEB_HISTORY_DIR` | 与状态文件同目录的 `.agent-web-history` | 通用会话存档目录；旧的 `.pi-web-history` 目录存在时自动沿用 |
| `AGENT_WEB_AGENT` / `PI_WEB_AGENT` | `pi` | 初始智能体（`pi` / `codex` / `opencode`） |
| `AGENT_WEB_ARGS` / `PI_WEB_ARGS` | 空 | 追加给 Pi RPC 启动命令的参数，空格分隔 |
| `AGENT_WEB_MDNS` / `PI_WEB_MDNS` | 开启 | 设为 `0` 关闭 mDNS；仅 `HOST=0.0.0.0` 或 `::` 时启用 |
| `PI_BIN` | `pi` | Pi CLI 可执行文件 |
| `PI_SESSION_ID` | 状态文件中的值 | 启动时强制指定 Pi 会话 ID |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi 模型配置文件目录 |
| `CODEX_HOME` | `~/.codex` | Codex 配置目录，用于读取 `.env` 和 `config.toml`，以及会话目录 |
| `OPENCODE_CONFIG` | `~/.config/opencode/opencode.json` | OpenCode 配置文件 |

## 使用说明

### 对话与智能体

1. 顶部选择智能体与模型；运行中禁止切换智能体（会提示等待或先停止）。
2. 输入消息，按 `Enter` 发送，`Shift+Enter` 换行。
3. 点击 **停止** 中止当前任务；点击 **新建会话** 清空历史并开始新会话。
4. 工具执行期间显示工具卡片；扩展请求弹出确认/选择/输入/编辑器对话框。

### 历史会话

点击顶部连接状态圆点左侧的 **历史** 按钮：

- 列表按最近更新时间倒序显示所有已接入智能体的历史会话，包含标题、预览、消息数和时间。
- 点击标题切换到该会话并继续对话；切换不会打断正在运行的其他会话，原会话在后台继续运行。
- 运行中也可以直接切换；切回仍在运行的会话时，会立即显示当前生成内容。

### 文件管理

点击右上角文件按钮打开文件面板（手机端为抽屉）：

- 目录项点击进入，面包屑返回上级。
- 文本文件点击打开，修改后点击 **保存** 或 `Ctrl/Cmd + S`。
- Markdown 文件有 **预览** 按钮；图片直接预览；PDF 提供新标签页打开/下载；二进制文件提供下载。
- 支持新建文件、新建文件夹、上传（最大 8MB）、删除、从磁盘重载。
- 智能体执行工具或回合结束后会自动刷新目录和当前打开的文件（700ms 防抖）。

### 网页预览

打开 `.html` / `.htm` / `.xhtml` 文件后：

- 文件列表中的 **▶**：在当前文件区以内嵌方式预览。
- **运行预览**：切换到内嵌预览；按钮变为 **返回编辑**。
- **浏览器打开**：在浏览器新窗口打开预览，不占用当前控制台窗口。
- 有未保存修改时，预览前自动保存；预览使用 `v=时间戳` 避免缓存；切换文件、删除或清空文件时自动重置 iframe。

预览地址：`/preview/<工作区相对路径>`；开启令牌时为 `/preview/<URL 编码后的 token>/<工作区相对路径>`。

预览页面默认使用 `sandbox` CSP：允许脚本、表单、弹窗、下载、指针锁定，但不授予与主程序同源权限。HTML 中的根路径资源（如 `/assets/app.css`）会被改写为 `/preview/.../assets/app.css`；相对路径保持原样。

### 会话恢复

- 服务每次处理 `get_state` 响应时，将 `sessionId` 写入状态文件（权限 `0600`）。
- 重启后如果未设置 `PI_SESSION_ID`，Pi 使用状态文件中的会话 ID 启动。
- Codex / OpenCode 的会话 ID、消息历史，以及当前智能体和模型选择也会写入状态文件；重启后自动恢复。
- 所有经由 agent-web 运行过的外部会话还会写入通用会话存档，作为历史列表与读取的兜底。

## HTTP API 摘要

除 `/`、`/favicon.ico` 和带令牌的预览路径外，启用 `AGENT_WEB_TOKEN` 后 API 需要鉴权（`?token=`、`Authorization: Bearer <token>` 或 `X-Agent-Web-Token: <token>`）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 返回内嵌单页控制台 |
| GET | `/api/events` | SSE 事件流 |
| GET | `/api/status` | 服务与当前状态 |
| GET | `/api/agents` | 智能体与模型列表；`?refresh=1` 强制刷新 |
| POST | `/api/agent` | 切换智能体/模型：`{"agent":"codex","model":{"provider":"...","id":"..."}}` |
| GET | `/api/history/sessions` | 所有智能体的历史会话列表：`{"sessions":[...],"warnings":[...]}` |
| GET | `/api/history/session?agent=&id=` | 读取单个历史会话（含规范化后的 `messages`） |
| POST | `/api/history/switch` | 切换到历史会话：`{"agent":"codex","id":"..."}` |
| POST | `/api/command` | 向当前智能体发送命令（见下） |
| GET | `/api/files?path=` | 列出工作区目录 |
| GET | `/api/file?path=` | 读取文件（文本/图片/PDF/二进制分类） |
| GET | `/api/file/raw?path=` | 原始文件响应；`&download=1` 下载 |
| POST | `/api/file` | 写入/新建文件，支持 UTF-8 和 base64 |
| POST | `/api/files/mkdir` | 新建目录 |
| POST | `/api/files/delete` | 删除文件或目录 |
| GET | `/preview/<path>` | 静态网页预览 |
| GET | `/<path>` | 带预览 Cookie 时的根路径资源回退 |

常用命令类型（`POST /api/command`）：

```json
{"type":"prompt","message":"你好"}
{"type":"abort"}
{"type":"new_session"}
{"type":"get_state"}
{"type":"get_messages"}
{"type":"get_available_models"}
{"type":"extension_ui_response","id":"...","confirmed":true}
```

## 接入新智能体

在 `agent-web.mjs` 中按以下步骤扩展，即可让新智能体具备对话、流式输出和历史会话能力：

1. **定义**：在 `AGENT_DEFS` / `AGENT_ORDER` 登记名称和可执行文件；在 `agentRuntime` 增加运行时状态，并在模型探测中读取其可用模型。
2. **流式运行**（必须）：使用对方的增量接口（delta / SSE / JSON-RPC 通知）。收到增量后立即调用 `rt.appendText(delta)` / `rt.appendThinking(delta)`，不要等整段回复完成后才输出；工具调用使用 `tool_execution_start` / `tool_execution_end` 实时推送。只有对方确实不提供增量时，才在完成事件里整段补上。
3. **结束收尾**：结束时调用 `finalizeExternalRun()`（或 `finishExternalRun()`），会自动保存历史并写入通用会话存档。
4. **历史会话**（可选）：如果对方有自己的会话存储，在 `HISTORY_PROVIDERS` 中登记 `list` / `get` / `switchTo`。没有登记时，历史列表会自动使用通用会话存档，仍可查看和切换。

`AGENT_DEFS` 上方有同样的接入约定注释，便于对照。

## 部署与守护

```bash
while true; do
  PORT=8099 HOST=0.0.0.0 node /path/to/agent-web.mjs
  echo "agent-web exited, restarting..."
  sleep 2
done
```

也可以交给 systemd、supervisord 或手机端常驻进程管理。注意：

- 重启服务会导致 SSE 短暂断开，前端会自动重连并重新同步；正在运行的智能体进程会被终止。
- 通过局域网访问时，确保系统没有限制该端口的后台网络访问。
- 建议只在可信局域网使用；需要公网访问时使用令牌和 HTTPS 反向代理。

## 测试

项目没有第三方测试框架依赖，使用语法检查、Node 临时服务集成测试和前端交互测试。已验证：

- `node --check agent-web.mjs` 与内嵌脚本提取后的语法检查；
- 主页、SSE、文件 API、令牌鉴权；
- 路径穿越与符号链接逃逸防护；
- 文件新建、写入、读取、删除、目录索引；
- 预览根路径资源改写、CSP、预览 Cookie 回退、存储兼容脚本；
- 文件区 **▶**、**运行预览**、**返回编辑**、**浏览器打开** 的 DOM 交互；
- 预览页在 `localStorage` 被沙箱禁止时的内存兜底；
- 服务重启后 Pi 会话保留；
- 多智能体模型探测与缓存、运行中切换策略、多会话并行；
- Codex app-server 增量流式输出、中止、同会话续接；
- 所有智能体（Pi / Codex / OpenCode / 仅有通用存档的智能体）的历史会话列表、读取和切换。

详细测试用例、结果和限制见[详细设计文档](docs/设计文档.md#6-项目测试)。

## 常见问题

**Q：`http://127.0.0.1:8099/` 打不开？**  
确认服务进程存在且端口监听正确，并查看启动日志打印的局域网地址。重启服务期间会有约 2 秒不可用，稍后刷新即可。

**Q：页面一直显示“实时连接已断开”？**  
前端会指数退避重连；检查服务是否重启、浏览器是否限制后台连接、网络是否切换。点击提示条中的 **刷新重连** 可重新加载页面。

**Q：点击“浏览器打开”没有新窗口？**  
浏览器可能拦截弹窗。请允许本站弹出窗口；部分手机浏览器会把新窗口显示为新标签页。

**Q：预览页面空白或脚本不执行？**  
确认文件是 `.html/.htm/.xhtml`，并检查页面是否依赖沙箱禁止的能力。当前已对 `localStorage`/`sessionStorage` 提供内存兜底，但 `document.cookie`、跨域请求、Service Worker 等仍受沙箱限制。

**Q：`/api/...` 返回 401？**  
服务启用了 `AGENT_WEB_TOKEN`。通过 `/?token=...` 打开，或使用 `Authorization: Bearer <token>` / `X-Agent-Web-Token: <token>` 访问 API。

**Q：为什么切换智能体提示正在运行？**  
任一智能体运行中时，`POST /api/agent` 会拒绝切换，先点击停止或等待回合结束。历史会话切换不受此限制，原会话会在后台继续运行。

**Q：从 pi-web 升级后，原来的设置和会话还在吗？**  
在。旧的 `PI_WEB_*` 环境变量、`~/.pi-web-state.json` 和 `~/.pi-web-history` 会被自动沿用；也可以改用新的 `AGENT_WEB_*` 变量和文件名。

## 项目结构

```text
agent-web.mjs              单文件服务端 + 内嵌前端控制台
README.md                  项目说明
docs/设计文档.md           需求、架构、详细设计、代码设计、测试与运维
```

工作区中其他文件是运行过程中产生的示例、下载或测试素材，不属于本项目。

## 已知限制

- 单文件设计便于部署，但服务端与前端代码耦合在一个文件中，继续扩展时建议拆分模块。
- 未实现用户体系、权限分级、速率限制和审计日志；公网部署前应补充。
- 预览页沙箱下 `localStorage` 使用内存兜底，刷新后不保留；如页面需要持久存储，应改为同源独立部署。
- 流式输出依赖各智能体的增量接口；对方不提供增量时（如旧版 Codex CLI），只能按完成事件整段输出。
- 仅有通用存档的智能体会话不能续接到智能体自身的会话存储，仅保存和展示历史消息。
