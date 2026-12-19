# 更新日志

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
