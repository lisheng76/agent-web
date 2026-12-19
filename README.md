# agent-web

**单文件、零第三方依赖的多智能体网页控制台**：用浏览器访问本机或局域网里的 Pi、Codex、OpenCode、Claude Code 等任意 CLI 智能体，自动发现、自动连接，同时提供工作区文件管理和网页预览。

> 原名 `pi-web`，现更名为 **agent-web**。旧的 `PI_WEB_*` 环境变量、`~/.pi-web-state.json` 状态文件和 `x-pi-token` 请求头仍然兼容（详见[环境变量](#环境变量)）。
>
> 源码：[agent-web.mjs](agent-web.mjs) · 详细设计：[docs/设计文档.md](docs/设计文档.md)

## 功能特性

- **任意智能体自动侦测连接**：启动时与运行期间持续扫描 `PATH` 与自定义配置，发现 Pi、Codex、OpenCode、Claude Code、Gemini CLI、Aider、Qwen Code、Cursor Agent 等已安装 CLI 后自动接入，新装或卸载无需重启；运行期间变化通过 SSE 实时同步到网页。
- **通用 CLI 适配器**：任意智能体 CLI 都可以在 `~/.agent-web-agents.json` 或环境变量中声明命令、参数、提示词传入方式、输出格式（纯文本 / NDJSON 流）后直接使用，无需改代码。
- **真正的流式输出**：文本、思考过程、工具调用都实时推送，所有支持的智能体均为逐字流式；接入约定见[接入新智能体](#接入新智能体)。
- **历史会话**：可查看所有已接入智能体的历史会话列表，点击标题即可切换并继续对话；运行中也可切换，原会话在后台继续运行，多个会话可同时运行。
- **多会话并行**：正在运行的会话可以随时切换智能体、切换历史会话或新建会话，原会话转入后台继续执行；同一智能体可同时跑多个会话，完成后统一出现在历史列表。
- **所有接入的智能体都进历史列表**：Pi / Codex / OpenCode / Claude Code / Gemini CLI 均有原生会话读取器；任意新接入 CLI 的原生历史（Gemini / Claude 目录结构）会被自动发现，同时每次经由 agent-web 运行的会话都会写入通用的存档作为兜底（即使 CLI 不返回会话 ID），无需额外适配。
- **交互式 UI 请求**：支持扩展发起的 `confirm`、`select`、`input`、`editor` 和 `notify`。
- **AI 回复富文本渲染**：对话过程中（流式阶段与最终消息）自动渲染 Markdown、LaTeX 公式、图片、音频和视频；流式刷新时复用已有媒体播放器节点，避免播放中断。
- **Markdown 与公式**：支持标题、段落、强调、删除线、引用、列表、任务列表、表格、链接、行内代码、代码块（带复制按钮）以及 `$...$`、`$$...$$`、`\(...\)`、`\[...\]` 数学公式；内置 Temml（MIT）将 LaTeX 离线转换为 MathML，不依赖 CDN。
- **媒体嵌入**：支持 `![说明](图片/音频/视频)`、`<img>`、`<audio>`、`<video>` 标签、裸媒体路径以及工作区相对路径，自动解析为可播放的图片/音频/视频元素。
- **工作区文件管理**：目录浏览、面包屑导航、新建文件/目录、上传（最大 32MB）、删除、文本编辑、保存、重载。
- **多类型文件查看**：文本编辑、Markdown + 公式预览、图片预览、音频播放、视频播放、PDF 打开/下载、二进制下载；音视频支持 HTTP Range 流式播放与拖动进度。
- **网页预览**：默认在当前文件区内嵌 `iframe` 运行，也可点「浏览器打开」在新窗口打开；自动改写 HTML/CSS 根路径资源，沙箱隔离，并对 `localStorage`/`sessionStorage` 提供内存兜底。
- **访问控制**：可选令牌（`AGENT_WEB_TOKEN`），支持查询参数、`Authorization: Bearer`、`X-Agent-Web-Token` 三种鉴权方式。
- **多会话恢复**：会话 ID、历史、当前智能体与模型选择写入状态文件，重启后恢复。
- **自适应网页**：桌面、平板、手机与横竖屏自适应布局；窄屏下顶栏自动拆分为两行，输入区与弹窗自适应视口，手机端文件面板以抽屉形式打开，触控设备自动增大点击区域。
- **局域网访问**：监听 `0.0.0.0` 时打印所有局域网 IPv4 地址，并提供 `agentweb.local`（兼容 `piweb.local`）mDNS 解析。
- **健壮性**：原子写入、工作区路径越界/符号链接逃逸防护、请求体与文件大小限制、SSE 心跳与重连、退出时清理子进程。

## 支持的智能体与流式输出

| 智能体 | 运行方式 | 流式输出 | 历史会话读取 | 备注 |
| --- | --- | --- | --- | --- |
| Pi | `pi --mode rpc`（JSONL RPC） | ✅ 文本、思考、工具实时 | ✅ `~/.pi/agent/sessions/` | 支持运行中继续输入（steer） |
| Codex | `codex app-server --stdio`（JSON-RPC） | ✅ `item/agentMessage/delta` 等增量通知 | ✅ `$CODEX_HOME/sessions/` | 旧版不支持 app-server 时自动回退 `codex exec --json`（整段输出） |
| OpenCode | 本地 `opencode serve` SSE 事件流 | ✅ 文本、思考、工具状态实时 | ✅ 本地服务会话列表 | 旧版（V1）回退 `opencode run --format json` |
| Claude Code | `claude -p --output-format stream-json --verbose` | ✅ 文本、思考增量实时 | 通用会话存档 | 自动检测 `--include-partial-messages`，支持 `--resume` 多轮续接 |
| Gemini CLI / Aider / Qwen Code / Cursor Agent | 内置 CLI 参数模板，按 PATH 自动发现 | ✅ 文本实时（逐块输出） | 通用会话存档 | 具体参数见 `KNOWN_AGENT_SPECS`，可在配置文件中覆盖 |
| 任意自定义 CLI 智能体 | 配置文件 / `AGENT_WEB_AGENTS` 声明 | 纯文本或 NDJSON 流 | 通用会话存档 | 支持 `prompt_via`、`input_format`、`continue_args`、`env`、`timeout_seconds` |

> 通用会话存档位于 `~/.agent-web-history/<agent>/<sessionId>.json`，凡是经由 agent-web 运行过的外部会话都会保存，是历史会话列表的兜底来源。

## 运行要求

| 项目 | 说明 |
| --- | --- |
| 运行时 | Node.js（建议 18+；当前验证版本 v24） |
| 依赖 | 无第三方 npm 依赖，仅使用 Node 内置模块 |
| 前端 | 单文件内嵌 HTML + CSS + 原生 JavaScript |
| 通信 | HTTP JSON API + Server-Sent Events（SSE） |
| 智能体 | 已安装并在 `PATH` 中（或通过环境变量指定可执行文件）的 Pi / Codex / OpenCode / Claude Code 等；其他 CLI 可在配置文件中声明 |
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
| `AGENT_WEB_AGENT` / `PI_WEB_AGENT` | `pi` | 初始智能体 ID（可为 `pi` / `codex` / `opencode`、自动发现的 `claude` / `gemini` 等或自定义智能体 ID） |
| `AGENT_WEB_SCAN_MS` / `PI_WEB_SCAN_MS` | `15000` | 运行期间自动侦测 `PATH` 与自定义配置的间隔（毫秒）；设为 `0` 关闭定时扫描 |
| `AGENT_WEB_AGENTS` / `PI_WEB_AGENTS` | 空 | 内联自定义智能体配置（JSON 数组或 `{"agents":[...]}`），优先级高于配置文件 |
| `AGENT_WEB_AGENTS_FILE` / `PI_WEB_AGENTS_FILE` | 空 | 额外的自定义智能体配置文件路径；默认还会读取 `~/.agent-web-agents.json`、工作区 `.agent-web-agents.json` 和脚本目录 `agents.json` |
| `AGENT_WEB_DEBUG_AGENTS` / `PI_WEB_DEBUG_AGENTS` | 关闭 | 设为 `1` 时在服务端日志输出各智能体探测耗时与可执行文件路径 |
| `AGENT_WEB_DEBUG_HISTORY` / `PI_WEB_DEBUG_HISTORY` | 关闭 | 设为 `1` 时在服务端日志输出各智能体历史会话扫描耗时与数量 |
| `AGENT_WEB_ARGS` / `PI_WEB_ARGS` | 空 | 追加给 Pi RPC 启动命令的参数，空格分隔 |
| `AGENT_WEB_MDNS` / `PI_WEB_MDNS` | 开启 | 设为 `0` 关闭 mDNS；仅 `HOST=0.0.0.0` 或 `::` 时启用 |
| `PI_BIN` | `pi` | Pi CLI 可执行文件 |
| `PI_SESSION_ID` | 状态文件中的值 | 启动时强制指定 Pi 会话 ID |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi 模型配置文件目录 |
| `CODEX_HOME` | `~/.codex` | Codex 配置目录，用于读取 `.env` 和 `config.toml`，以及会话目录 |
| `OPENCODE_CONFIG` | `~/.config/opencode/opencode.json` | OpenCode 配置文件 |
| `GEMINI_HOME` / `GEMINI_DIR` / `GEMINI_CONFIG_DIR` | `~/.gemini` | Gemini CLI 配置目录，其下的 `tmp/<项目>/chats/` 自动作为历史会话来源；设置后优先读取该目录 |
| `CLAUDE_CONFIG_DIR` / `CLAUDE_HOME` | `~/.claude` | Claude Code 配置目录，其下的 `projects/<编码后的项目路径>/*.jsonl` 自动作为历史会话来源；设置后优先读取该目录 |
| `QWEN_HOME` / `QWEN_DIR` / `QWEN_CONFIG_DIR` | `~/.qwen` | Qwen Code 配置目录（Gemini 格式），设置后优先读取该目录 |

## 使用说明

### 对话与智能体

1. 顶部选择智能体与模型；运行中也可以直接切换，原会话在后台继续运行，不会中断。
2. 输入消息，按 `Enter` 发送，`Shift+Enter` 换行。
3. 点击 **停止** 中止当前会话；点击 **新建会话** 开启一个全新会话，原会话若正在运行会转入后台继续，多个会话可并行。
4. 工具执行期间显示工具卡片；扩展请求弹出确认/选择/输入/编辑器对话框。

### 富媒体渲染

AI 回复、历史消息和 Markdown 文件预览共用同一套富文本渲染器，流式输出阶段也会实时渲染。

#### Markdown

支持标题、粗体、斜体、删除线、引用、有序/无序/嵌套列表、任务列表、表格、链接、行内代码、围栏代码块（带复制按钮）以及图片和媒体嵌入。

#### 数学公式

- 行内公式：`$E = mc^2$`、`\(a^2 + b^2 = c^2\)`
- 块级公式：`$$...$$`、`\[...\]`、`\begin{aligned}...\end{aligned}`
- 页面内嵌 Temml（MIT）离线将 LaTeX 转换为 MathML，不依赖 CDN，断网或局域网环境同样可用。

#### 图片、音频与视频

| 写法 | 渲染结果 |
| --- | --- |
| `![说明](demo.png)` | 图片 |
| `![说明](sound.mp3)` / `![说明](sound.wav)` | 音频播放器 |
| `![说明](demo.mp4)` | 视频播放器 |
| `<img src="demo.png" alt="说明">` | 图片 |
| `<audio controls src="sound.mp3"></audio>` | 音频播放器 |
| `<video controls src="demo.mp4" poster="demo.png"></video>` | 视频播放器 |
| 单独一行的 `demo.png` / `sound.wav` / `demo.mp4` | 自动识别并嵌入 |

- 支持工作区相对路径（Markdown 文件相对于所在目录，聊天消息相对于工作区根目录）、工作区绝对路径、`/api/file/raw`、`http(s)://`、`data:` 以及 `sandbox:` 前缀。
- 图片：`png / jpg / jpeg / gif / webp / svg / bmp / ico / avif`。
- 音频：`mp3 / wav / ogg / oga / m4a / aac / flac / opus / weba / mid / midi`。
- 视频：`mp4 / webm / mov / m4v / mkv / avi / ogv / 3gp / mpeg / mpg / m2ts`。
- 流式输出期间复用已有音频/视频播放器节点，避免逐字刷新时重新加载或中断播放。
- 详细语法、示例和浏览器兼容性见 [富媒体渲染与文件预览](docs/富媒体渲染与文件预览.md)。

### 历史会话

点击顶部连接状态圆点左侧的 **历史** 按钮：

- 列表按最近更新时间倒序显示所有已接入智能体的历史会话，包含标题、预览、消息数和时间。
- **自动发现原生历史**：Gemini CLI（`~/.gemini/tmp/<项目>/chats/*.jsonl|.json`）、Claude Code（`~/.claude/projects/<编码项目路径>/*.jsonl`）的历史会话无需先经由本网页运行，打开列表即可看到；Qwen Code（`~/.qwen/tmp/...`）等相同格式的 CLI 同样自动识别。
- **任意新接入智能体**：每条经由 agent-web 运行的会话都会自动写入通用存档（CLI 不返回会话 ID 时自动生成本地 `web-...` 会话 ID），因此新智能体的会话也会出现在列表；原生 Gemini / Claude 格式目录或自定义 `history` 路径会被自动发现。
- 点击标题切换到该会话并继续对话（Gemini 使用 `--resume <会话ID>`、Claude Code 使用 `--resume <会话ID>`）；切换不会打断正在运行的其他会话，原会话在后台继续运行。
- 运行中也可以直接切换；切回仍在运行的会话时，会立即显示当前生成内容。

### 文件管理

点击右上角文件按钮打开文件面板（手机端为抽屉）：

- 目录项点击进入，面包屑返回上级。
- 文本文件点击打开，修改后点击 **保存** 或 `Ctrl/Cmd + S`。
- Markdown 文件有 **预览** 按钮，支持完整 Markdown、公式和媒体渲染；图片、音频、视频直接预览/播放；PDF 提供新标签页打开/下载；二进制文件提供下载。
- 支持新建文件、新建文件夹、上传（最大 32MB）、删除、从磁盘重载。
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
- Codex / OpenCode / 通用 CLI 智能体的会话 ID、消息历史，以及当前智能体和模型选择也会写入状态文件；重启后自动恢复。
- 所有经由 agent-web 运行过的外部会话还会写入通用会话存档，作为历史列表与读取的兜底。

## HTTP API 摘要

除 `/`、`/favicon.ico` 和带令牌的预览路径外，启用 `AGENT_WEB_TOKEN` 后 API 需要鉴权（`?token=`、`Authorization: Bearer <token>` 或 `X-Agent-Web-Token: <token>`）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 返回内嵌单页控制台 |
| GET | `/api/events` | SSE 事件流 |
| GET | `/api/status` | 服务与当前状态 |
| GET | `/api/agents` | 智能体与模型列表（含 `source` / `version` / `description`）；`?refresh=1` 强制刷新 |
| POST | `/api/agent` | 切换智能体/模型：`{"agent":"codex","model":{"provider":"...","id":"..."}}` |
| GET | `/api/history/sessions` | 所有智能体的历史会话列表：`{"sessions":[...],"warnings":[...]}` |
| GET | `/api/history/session?agent=&id=` | 读取单个历史会话（含规范化后的 `messages`） |
| POST | `/api/history/switch` | 切换到历史会话：`{"agent":"codex","id":"..."}` |
| POST | `/api/command` | 向当前智能体发送命令（见下） |
| GET | `/api/files?path=` | 列出工作区目录 |
| GET | `/api/file?path=` | 读取文件（文本/图片/音频/视频/PDF/二进制分类） |
| GET/HEAD | `/api/file/raw?path=` | 原始文件流；支持 `Range`（`206` / `416`）和 `Accept-Ranges`，`&download=1` 下载 |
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

### 方式一：任意 CLI 声明式接入（推荐，无需改代码）

把配置写入 `~/.agent-web-agents.json`、工作区 `.agent-web-agents.json`、脚本目录 `agents.json`，或通过 `AGENT_WEB_AGENTS_FILE` 指定文件路径，也可以直接用 `AGENT_WEB_AGENTS` 传入 JSON。配置支持数组、`{"agents":[...]}` 或对象映射形式；完整示例见 [agents.example.json](agents.example.json)。

```json
[
  {
    "id": "my-agent",
    "name": "My Agent",
    "command": "my-agent",
    "args": ["--print", "{{prompt}}"],
    "prompt_via": "arg",
    "input_format": "text",
    "continue_args": ["--resume", "{{session_id}}", "{{prompt}}"],
    "env": ["MY_AGENT_MODE=fast"],
    "models": [{ "id": "default", "label": "默认模型", "default": true }],
    "history": { "paths": ["~/.my-agent/sessions"], "format": "auto" },
    "timeout_seconds": 600
  }
]
```

| 字段 | 说明 |
| --- | --- |
| `id` / `name` | 智能体 ID 与显示名；`id` 也作为 URL 与状态文件中的标识 |
| `command` | 可执行文件名或路径；在 `PATH` 中自动解析，Windows 下优先匹配 `.exe` / `.cmd` / `.bat` |
| `args` | 参数模板数组，支持 `{{prompt}}`、`{{session_id}}`、`{{model}}`、`{{cwd}}` 占位符 |
| `prompt_via` | `arg`（通过参数传递）或 `stdin`（通过标准输入传递）；未填时根据 `args` 是否包含 `{{prompt}}` 推断 |
| `input_format` | `text`（纯文本流）、`stream-json` / `jsonl` / `ndjson`（逐行 JSON 事件）或 `auto`（根据首个非空字符自动判断） |
| `continue_args` | 同一会话后续轮次的参数模板；不填则每轮都使用 `args` |
| `env` | 追加环境变量，可为 `["KEY=VALUE"]` 或对象 |
| `models` / `default_model` / `model_args` | 可选模型列表、默认模型 ID，以及选择非默认模型时追加的参数模板 |
| `timeout_seconds` | 单次执行超时秒数，默认 `600`，最大 `3600` |
| `disabled` | 设为 `true` 可隐藏内置自动发现项或禁用一个配置项 |
| `probe_version` | 设为 `true` 时探测阶段额外执行 `--version` 并展示版本号 |
| `history` | 可选原生日志位置：`{ "paths": ["~/.my-agent/sessions"], "format": "auto" }`；`format` 可为 `auto` / `gemini` / `claude`，`paths` 可以是 CLI 根目录、`projects` 目录、`chats` 目录或单个项目目录 |

内置自动发现目录包括 `claude`、`gemini`、`aider`、`qwen`、`cursor-agent`（以及原生适配器 `pi` / `codex` / `opencode`）。同名自定义配置会覆盖内置项。NDJSON 解析兼容 Claude Code `stream_event` / `assistant` / `result`、Gemini CLI、Codex `item.completed`、OpenAI 兼容 `choices[].delta` 以及常见 `delta` / `text` 事件。

Gemini CLI 运行参数已带 `--session-id {{session_id}}`（首次）与 `--resume {{session_id}}`（续接），因此网页里新建/继续的 Gemini 会话会直接写入 Gemini 自己的会话目录。

### 历史会话的自动接入规则

1. **内置专用读取器**：Pi、Codex、OpenCode、Gemini CLI、Claude Code 直接从各自的原生会话存储读取（按当前工作区过滤），并支持切换续聊。
2. **任意新智能体的原生历史**：对所有通用 CLI 智能体，自动探测以下位置并按内容格式识别：`~/.<id>`、`~/.<命令名>`、`~/.config/<id>`、`~/.config/<命令名>`，以及配置中的 `history.paths`；识别 Gemini 风格（含 `tmp/*/chats` 或 `chats/*.jsonl`）与 Claude 风格（含 `projects/*/*.jsonl`）目录。
3. **通用会话存档兜底**：所有经由 agent-web 运行的会话都会写入 `~/.agent-web-history/<agent>/<id>.json`；CLI 未返回会话 ID 的文本型 CLI 会获得 `web-<uuid>` 本地会话 ID，同样可列入历史、查看消息并切换。
4. **去重**：同一智能体同一会话 ID 同时存在于原生历史与存档时，优先展示原生记录。

公式与媒体渲染细节见 [富媒体渲染与文件预览](docs/富媒体渲染与文件预览.md)。

服务运行期间每 `AGENT_WEB_SCAN_MS` 毫秒扫描一次可执行文件与配置变化；新增或移除智能体后会自动刷新缓存并通过 SSE `agents` 事件通知所有网页，无需重启服务。也可以点击网页顶部的 **⟳** 按钮或调用 `GET /api/agents?refresh=1` 立即重新探测。

### 方式二：原生协议适配器（修改代码）

需要支持智能体专有的流式 RPC / SSE 协议时，在 `agent-web.mjs` 中扩展：

1. **定义**：在 `AGENT_DEFS` 登记原生智能体；通用 CLI 使用 `KNOWN_AGENT_SPECS` 或自定义配置。模型探测在 `detectAgents()` 中统一处理。
2. **流式运行**：使用对方的增量接口，收到增量后立即调用 `rt.appendText(delta)` / `rt.appendThinking(delta)`，工具调用使用 `tool_execution_start` / `tool_execution_end` 实时推送。
3. **结束收尾**：结束时调用 `finalizeExternalRun()`（或 `finishExternalRun()`），会自动保存历史并写入通用会话存档。
4. **历史会话**（可选）：如果对方有自己的会话存储，在 `HISTORY_PROVIDERS` 中登记 `list` / `get` / `switchTo`；也可以不写代码：在配置中声明 `history` 路径，或依赖自动目录探测与通用会话存档。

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
- 任意智能体自动发现：内置 CLI 目录、自定义 `.agent-web-agents.json`、运行期间新出现的 CLI 自动推送 SSE `agents` 事件；
- Windows 下 `.cmd` / `.bat` 包装器解析与进程树终止；
- Claude Code 流式思考/文本解析、结果去重与 `--resume` 多轮续接；
- Codex app-server 增量流式输出、中止、同会话续接；
- 所有智能体（Pi / Codex / OpenCode / Claude Code / Gemini CLI / 自定义 CLI）的历史会话列表、读取和切换；
- Gemini CLI 原生历史自动发现（`~/.gemini/tmp/<项目>/chats` 的 JSONL / 旧版 JSON，过滤其他工作区与 subagent）；Gemini 新会话自动带 `--session-id`、续聊自动带 `--resume`；
- Claude Code 原生历史自动发现（`~/.claude/projects/<编码路径>/*.jsonl`，按文件内 `cwd` 过滤侧链）、Gemini/Claude 原生会话切换后 `get_state` 与 `current` 标记一致；
- 无会话 ID 的通用文本 CLI 自动生成 `web-<uuid>` 本地会话 ID 并进入历史列表，切换后仍可按当前会话继续；
- 自定义配置 `history: {paths, format}` 指向 Gemini 目录时自动读取历史；
- 历史列表二次加载缓存（Pi / Codex 摘要按 mtime+size 缓存、原生历史 1.5s TTL），首次扫描后响应从 ~2.5s 降至 ~0.15s；
- 响应式布局在 320 / 360 / 768 / 1440 宽度下无横向溢出，手机端文件抽屉打开/关闭与桌面/移动切换正常。
- AI 流式回复与最终消息中的 Markdown、行内/块级公式、图片、音频、视频、表格和代码块渲染；
- Markdown 文件预览、相对路径媒体解析、图片/音频/视频文件直接预览；
- 音视频 HTTP Range 请求（`206 Partial Content`）、HEAD、无效范围 `416` 与拖动播放；
- 流式刷新期间复用音频/视频播放器节点，不重复加载或中断播放。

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

**Q：切换智能体或新建会话会中断正在运行的会话吗？** 不会。切换智能体、切换历史会话或点击 **新建会话** 时，当前正在运行的会话会转入后台继续执行（进程与输出都保留），前端视图切换到新的会话/智能体，可以继续发消息并行工作；后台会话完成后会写入历史列表，切回即可查看结果。

**Q：从 pi-web 升级后，原来的设置和会话还在吗？**  
在。旧的 `PI_WEB_*` 环境变量、`~/.pi-web-state.json` 和 `~/.pi-web-history` 会被自动沿用；也可以改用新的 `AGENT_WEB_*` 变量和文件名。

## 项目结构

```text
agent-web.mjs              单文件服务端 + 内嵌前端控制台
README.md                  项目说明
docs/设计文档.md           需求、架构、详细设计、代码设计、测试与运维
docs/富媒体渲染与文件预览.md  Markdown / 公式 / 图片 / 音频 / 视频渲染与预览说明
agents.example.json        自定义智能体配置示例
```

工作区中其他文件是运行过程中产生的示例、下载或测试素材，不属于本项目。

## 已知限制

- 单文件设计便于部署，但服务端与前端代码耦合在一个文件中，继续扩展时建议拆分模块。
- 未实现用户体系、权限分级、速率限制和审计日志；公网部署前应补充。
- 预览页沙箱下 `localStorage` 使用内存兜底，刷新后不保留；如页面需要持久存储，应改为同源独立部署。
- 流式输出依赖各智能体的增量接口；对方不提供增量时（如旧版 Codex CLI），只能按完成事件整段输出。
- 仅有通用存档的智能体会话不能续接到智能体自身的会话存储，仅保存和展示历史消息。
- 自动发现只负责识别已安装的 CLI；各 CLI 自身的登录、模型配置和权限策略仍由其配置文件或环境变量决定。
- 公式通过浏览器原生 MathML 渲染（Chrome 109+、Firefox、Safari 16.4+ 等现代浏览器支持）；极旧浏览器会回退显示 TeX 源码。
