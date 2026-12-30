# Pi Web - Development Notes

## Quick Start

```bash
npm run dev   # port 30141
```

Typecheck: `node_modules/.bin/tsc --noEmit`  
Lint: `npm run lint`  
**Never run `next build` during dev** — pollutes `.next/` and breaks `npm run dev`.

### 开发环境与正式环境隔离

- 代码天然分开：正式服务只跑 `~/.local/share/pi-web-runtime/current -> releases/<version>/node_modules/@agegr/pi-web`，本仓库只是源码目录，两者没有软链或 npm link。
- 用户数据默认共用 `~/.pi/agent`（会话、登录、模型、扩展、侧栏项目）。开发检出通过 `.env.local` 的 `PI_CODING_AGENT_DIR=~/.pi-dev/agent` 使用独立副本，端口仍是 30141；正式服务由 `service.env` 启动、监听 8081。`.env.local` 在 `.gitignore` 里，发布包的 `files` 也不含它。
- 会话文件格式只向前兼容：新版开发版改写过的会话，旧版正式版可能读不了。要让开发版碰正式会话，先复制到 `~/.pi-dev/agent/sessions` 再打开，不要两边同时打开同一个 `.jsonl`（会触发 `409 session_external_write`）。
- `scripts/macos-service.sh` 的 `assert_installed_package()` 拒绝在 git 检出里 `start`/`restart`：校验在 `stop` 之前执行，所以误执行不会先停掉正式进程。`restart` 在 `stop_service` 之前还要过 `preflight_start`（构建产物、`service.env`、密码、解析 node）：`launchctl submit` 的作业只有 `/usr/bin:/bin:/usr/sbin:/sbin`，缺 node 时若先停机再失败，一次失败的更新就会连带停掉健康实例。安装包里的同一文件逐字相同，靠是否存在 `.git` 区分。
- 正式运行日志由 launcher 管理，服务脚本把 `PI_WEB_LOG_FILE` 指向运行目录的 `prod.log`，launchctl 的 stdout/stderr 指向 `/dev/null`，不能再让 launchctl 持有日志 inode，否则轮转后旧文件仍在增长。日志由独立工作线程按天/10MiB 轮转、每分钟清理，最多保留 7 天且总量 300MiB；开发日志默认跟随独立 agentDir。新规则要重新用更新后的服务脚本注册后才生效。

### Dev server troubleshooting

- Before starting a server, run `lsof -nP -iTCP:30141 -sTCP:LISTEN` and reuse the existing Pi Web process when it is healthy. A second `next dev` for the same checkout cannot use a different port as a workaround because both processes contend for `.next/dev/lock`.
- A browser-only `Module ... factory is not available` overlay usually means that tab has a stale Turbopack/HMR graph; it does not prove the server or source is broken. First call the browser's explicit reload action, then compare the current server log and a direct HTTP/API request.
- Restart only after the failure reproduces from a fresh page and the server-side checks also fail. Stop the exact dev process gracefully, move `.next` into a `mktemp -d` backup, and restart with the standard `npm run dev` command.
- Do not use `next dev --webpack` as a fallback. This repository's development graph can fail on `undici` imports such as `node:console`; development is expected to use Turbopack.
- Next.js may append a generated `BEGIN:nextjs-agent-rules` block to `AGENTS.md` when `next dev` starts. Treat that as generated tooling output, verify it with `git status`, and do not include it in an unrelated feature commit.
### 测试运行位置（e2e / 单测 / tsc）

**全部在局域网 Windows 机 `syynas` 上跑，本机不要跑 e2e。**

| 项目 | 位置 |
| --- | --- |
| 连接（agentsshcli） | `syynas` = `syy@10.0.0.3`，Windows 10，cmd shell |
| 工作副本（源码 + `node_modules`） | `syynas:E:\project\pi-web-e2e\app` |
| 整树传输用的临时包 | `syynas:E:\project\pi-web-e2e\src.tgz` |
| Playwright 浏览器 | 用机器上已装的 Google Chrome（`set E2E_BROWSER_CHANNEL=chrome`），不依赖 `%USERPROFILE%\AppData\Local\ms-playwright` |
| 测试产物 | `syynas:E:\project\pi-web-e2e\app\test-results\e2e\` |

- 为什么不在本机：主检出经常同时挂着 `npm run dev`、别的会话在改的文件和 `.next/dev/lock`；`e2e/run.mjs` 会自己再起一个 `next dev`，既会被锁挡住，也会被并发保存的文件中途重载页面（表现为「`@` 提及面板、侧栏搜索框找不到」，与产品无关）；本机内存吃紧时 Playwright 的 Chrome 还会中途崩（`Target page, context or browser has been closed`）。
- 环境：远端 Node 23 / npm 11，`node_modules` 用 `npm ci` 装（postinstall 会跑 `bin/prepare-terminal.js` 与 SDK 补丁）。
- 同步改动，两条路都要**校验哈希**（`shasum -a 256 <文件>` vs 远端 `certutil -hashfile <file> SHA256`）：
  - 小文件：`agentsshcli upload syynas <本地绝对路径> E:/project/pi-web-e2e/app/<相对路径>`。实测它会把 300KB 的文件后半段写成全 0 却报 `File uploaded successfully`——不校验就等于没同步。
  - 稳妥做法（推荐）：`COPYFILE_DISABLE=1 tar czf` 打包（排除 `node_modules`、`.next`、`test-results`、`.git`、`._*`），本机 `python3 -m http.server <端口> --bind 10.0.0.4` 起个临时服务，远端用 Node `fetch` 拉下来再 `tar -xzf ... -C app`，最后按哈希核对。macOS 必须设 `COPYFILE_DISABLE=1`：仅排除 `._*` 仍会额外生成二进制 AppleDouble 文件，被当成 `._*.ts` 源码污染 lint、tsc 和构建。SSH 上传通道在这条链路上很不稳（大文件每次只前进 1~2MB）。
- 跑（三条都是远端路径 `E:\project\pi-web-e2e\app`）：
  ```
  agentsshcli exec --timeout 900000  syynas "cd /d E:\project\pi-web-e2e\app && node node_modules\typescript\bin\tsc --noEmit"
  agentsshcli exec --timeout 900000  syynas "cd /d E:\project\pi-web-e2e\app && node --test lib\ask-draft-store.test.mjs"
  agentsshcli exec --timeout 2700000 syynas "cd /d E:\project\pi-web-e2e\app && set E2E_BROWSER_CHANNEL=chrome & node e2e\run.mjs"
  ```
- 这台 Windows 上 `npx playwright install chromium` 会卡住（4 分钟 0 字节，但用 Node `fetch` 拉同一个 URL 立刻 200），所以 `e2e/run.mjs` 支持 `E2E_BROWSER_CHANNEL`：设成 `chrome`（或 `msedge`）就驱动机器上已装的浏览器；不设时仍用 Playwright 自带那份，本机与 CI 的默认行为不变。
- e2e 的浏览器上下文统一用 `e2e/browser-context.mjs` 的 `newContext()` 创建：它会预先关掉「开启完成任务通知」那条提示。那条提示也是 `role="dialog"` 并盖住右下角按钮，在别的机器上（实测 Windows）会让 `getByRole("dialog")` 命中两个元素、点击被它拦截。新写的用例请走这个 helper，别直接 `browser.newContext()`。
- 需要复现「CI(ubuntu) 才出现」的问题时，用 syynas 上停着的容器 `pi-web-linux`（`node:22-bookworm`，容器内 `/work` 已经 `npm ci` 过，`/src` 挂 `E:\project\pi-web-linux`）：`docker start pi-web-linux` 之后 `docker exec pi-web-linux bash -lc "cd /work && PI_WEB_TEST_CONCURRENCY=4 node scripts/run-tests.mjs"`，659 个文件约 2 分钟。容器以 root 运行，所以 `chmod` 类（只读目录）、SIGKILL/进程组、npm 网络相关的用例会假失败，别当成真 bug。
- **syynas 上只跑 e2e，不跑全量单测**：Windows 的文件权限（`chmod` 不生效，实测 0600 断言拿到 0666）与路径语义让 659 个文件里有 77 条必然失败，那是环境差异不是代码问题。单测与 `tsc` 的权威关卡仍是 CI（ubuntu）与本机 macOS 手动跑；syynas 只负责 e2e。
- Windows 侧自带的 `curl` 走不通（一律返回 000），探网络要用 Node 的 `fetch`。远端 `e2e/run.mjs` 自己会给子进程设临时 `PI_CODING_AGENT_DIR`，与本机无关，不要在那里复制 `.env.local`。

- 本机不再常驻验证 worktree：`.worktree/` 已进 `.gitignore`、`tsconfig.json` 的 `exclude` 与 `eslint.config.mjs` 的 `ignores`，临时需要用时就地建，记得同样用真 `node_modules` 副本（软链会让 Turbopack 起不来：`ENOENT .next/dev/server/pages/_app/build-manifest.json`），也别复制 `.env.local`。
- 任何手动起的 `next dev`（本机临时验证）必须显式带 `PI_CODING_AGENT_DIR=~/.pi-dev/agent`。漏掉时它连的是真实 `~/.pi/agent`，启动时的重启恢复会把 `pi-web:restart-recovery` 消息投进**真实**会话并替用户开回合。
- `E2E_SERVER_MODE=start`（先 `npm run build`）与 CI 一致，最可信；dev 模式冷编译会超过 e2e 的接口期限，挂了直接重跑一遍（缓存已热）。

### Upgrading pi

pi's packages depend on each other with `^` ranges, and the published pi-web's dependencies resolve afresh on install (no lockfile ships). Install every `@earendil-works/*` package the tree holds, the SDK's own dependencies included (`pi-codemode`, `pi-mcp`, `pi-telemetry`, …), with `npm install --save-exact`, so npm reuses those exact versions for the SDK's ranges. `lib/pi-packages.test.mjs` fails on any pi package that is not pinned that way; pi-web 0.12.0 pinned four, and installs after pi 1.2.0 paired pi-coding-agent 1.1.0 with pi-codemode 1.2.0. 升级时还要同时更新 `scripts/patch-pi-sdk-extension-cache.mjs` 的 `REVIEWED_SDK_VERSIONS`（先核对 `extensions/loader` 缓存段）并复核 `lib/agent-message-queue.ts` 依赖的 agent-core 队列结构。

---

## Architecture

```
Browser                Next.js Server              AgentSession (in-process)
  │                        │                               │
  ├─ GET /api/sessions ────▶ reads ~/.pi/agent/sessions/   │
  ├─ GET /api/sessions/[id] reads .jsonl file directly     │
  ├─ GET /api/agent/running ───────▶ running id snapshot   │
  │                        │                               │
  ├─ send message ─────────▶ POST /api/agent/[id]          │
  │                        │   startRpcSession() ─────────▶│ createAgentSession()
  │                        │   session.send(cmd) ─────────▶│ session.prompt()
  │                        │                               │
  ├─ SSE connect ──────────▶ GET /api/agent/[id]/events    │
  │                        │   session.onEvent() ◀─────────│ session.subscribe()
  │◀── data: {...} ─────────│                               │
```

**Session browsing** (read-only): reads `.jsonl` files through SDK `SessionManager` helpers and `lib/session-reader.ts` — no AgentSession created.  
**Sending a message**: `startRpcSession()` in `lib/rpc-manager.ts` creates an AgentSession in-process.

## UI Copy

Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.

## Bug Fixes

Fix a bug at its cause, reasoning from first principles and established best practice. Do not patch over the symptom.

### 每个缺陷都要有自动回归测试

- 每修复一个缺陷，都必须在同一批改动中新增或加强自动回归测试。一次修复多个缺陷时，每个缺陷都要能由独立的用例或参数化断言检出。仅手工验证、检查源码字样或运行无法检出该缺陷的旧测试，均不算完成。
- 先用能触发原问题的最小输入或操作顺序写测试，确认修复前因目标缺陷失败，再修复根因并确认同一测试通过。修复已完成时，在隔离环境用修复前的版本复验。无法复现旧版本时，仍须提交并运行回归测试，说明未验证的环节和原因。
- 将复现样例推广为性质测试，验证同类输入、边界值和事件顺序下都应成立的行为。保留最小反例作为固定用例。使用随机生成时记录可重放的种子和失败输入。界面或集成问题要覆盖实际触发路径，确保测试进入项目的自动测试入口。

---

## API Routes

Each route's methods and parameters; code elsewhere is found by name (`ls lib components hooks`) and through the topic notes' file lists.

```
app/api/
  sessions/route.ts               GET  list all sessions
  sessions/[id]/route.ts          GET/PATCH/DELETE session
  sessions/[id]/context/route.ts  GET ?leafId= — context for a specific leaf
  sessions/[id]/details/route.ts  GET file path + projected branch tree, without context
  sessions/[id]/export/route.ts   GET exported HTML for a session
  agent/new/route.ts              POST { cwd, message, toolNames?, provider?, modelId? }
  agent/[id]/route.ts             GET state | POST any command
  agent/[id]/events/route.ts      GET SSE stream
  agent/running/route.ts          GET currently-running session ids
  auth/api-key/[provider]/route.ts POST/DELETE provider API key storage
  auth/login/[provider]/route.ts  GET OAuth/device-code SSE | POST manual code
  auth/logout/[provider]/route.ts POST OAuth logout
  auth/providers/route.ts         GET OAuth and API-key provider lists
  clipboard-image/route.ts        POST read this machine's clipboard image as PNG (loopback only; WeChat paste fallback)
  cwd/validate/route.ts           POST validate/select a cwd
  default-cwd/route.ts            POST create ~/pi-cwd-YYYYMMDD
  files/[...path]/route.ts        GET file contents for viewer
  home/route.ts                   GET user home directory
  models/route.ts                 GET { models, modelList, defaultModel }
  models-config/route.ts          GET/PUT — read/write ~/.pi/agent/models.json
  models-config/catalog/route.ts  GET models.dev pricing presets
  models-config/discover/route.ts POST fetch a configured provider's upstream model list
  models-config/test/route.ts     POST test a configured model/provider
  plugins/route.ts                GET/POST package plugin management
  project-directories/route.ts    GET/POST/DELETE persisted sidebar directories
  sidebar-preferences/route.ts    GET/PATCH synchronized sidebar order and Pin state
  skills/route.ts                 GET/PATCH loaded skills and disable-model-invocation
  skills/install/route.ts         POST install skills through npx skills add
  skills/search/route.ts          GET/POST skills.sh search
  servers/route.ts                GET ?cwd= dev servers + declared configs | POST start a declared one
  servers/[id]/route.ts           POST { action: "stop" | "dismiss" }
  servers/[id]/logs/route.ts      GET recent output
  servers/settings/route.ts       GET/PUT Settings › General dev server switch
  scheduled-tasks/route.ts        GET ?cwd= the project's scheduled tasks
  scheduled-tasks/[id]/route.ts   POST { action: "pause" | "resume" | "run" | "delete" }
  scheduled-tasks/settings/route.ts GET/PUT Settings › General scheduled task switch
  background-commands/route.ts    GET ?cwd= the project's background commands
  background-commands/[id]/route.ts POST { action: "stop" | "dismiss" }
  background-commands/[id]/output/route.ts GET ?lines= latest output
  background-commands/settings/route.ts GET/PUT Settings › General background command switch
  restart-recovery/settings/route.ts GET/PUT Settings › General restart recovery switch
  subagents/settings/route.ts     GET/PUT built-in subagent feature setting
  worktrees/route.ts              GET/POST/DELETE git worktrees

lib/
  agent-client.ts      typed fetch helper for /api/agent commands
  draft-store.ts       local draft persistence helpers
  file-access.ts       allowed file roots for /api/files and worktrees
  file-paths.ts        client/server path encoding helpers
  markdown.ts          shared markdown helpers
  npx.ts               npx runner used by skill install
  pi-types.ts          local structural types for pi SDK objects
  project-directories.ts persisted directory list in ~/.pi/agent/pi-web-projects.json
  restart-recovery.ts agent 目录里的「未跑完的轮次」标记与启动恢复（lib/restart-recovery-settings.ts 是它的开关）
  sidebar-preference-state.ts shared pure order/Pin action reducer
  sidebar-preferences.ts versioned, locked server persistence for sidebar preferences
  sidebar-preferences-client.ts browser migration and HTTP adapter
  rpc-manager.ts      AgentSessionWrapper + registry + startRpcSession
  session-reader.ts   SessionManager wrappers + path cache + buildSessionContext adapter
  subagent-settings.ts  read/write ~/.pi/agent/agents/settings.json
  tool-presets.ts     PRESET_NONE/READ_ONLY/DEFAULT/FULL + getPresetFromTools()
  tool-preset-preference.ts  browser-persisted default for fresh sessions
  types.ts            shared TypeScript types
  normalize.ts        normalizeAssistantMessage() — normalizes toolCall field names and converts legacy <thinking> text blocks
  worktree.ts         project/worktree resolution and git worktree operations

components/
  AppShell.tsx        layout + URL state + tab management
  SessionSidebar.tsx  sidebar orchestration + FileExplorer
  ProjectSection.tsx  project row controls + virtualized session tree
  ChatWindow.tsx      chat composition + completion sound wrapper
  ChatInput.tsx       input bar + model/thinking/tools/compact controls
  MessageView.tsx     renders one message (user/assistant/toolCall/toolResult)
  BranchNavigator.tsx in-session branch switcher
  ChatMinimap.tsx     scroll minimap alongside the message list
  MarkdownBody.tsx    markdown renderer
  ModelsConfig.tsx    modal for editing models.json (opened from sidebar bottom)
  AgentsConfig.tsx    built-in subagent toggle + agent profile editor
  PluginsConfig.tsx   modal for installed package plugins
  SkillsConfig.tsx    modal for loaded/search/installable skills
  FileExplorer.tsx    file tree inside sidebar
  FileIcons.tsx       file icon helpers
  FileViewer.tsx      file content in a tab
  TabBar.tsx          tab bar (Chat + open file tabs)

hooks/
  useAgentSession.ts  messages + streaming + SSE + fork/navigate/reconciliation logic
  useAudio.ts         completion sound + browser AudioContext unlock
  useDragDrop.ts      shared drag/drop state
  useIsMobile.ts      responsive breakpoint hook
  useTheme.ts         theme state
```

---

## Key Design Decisions & Traps

### AgentSession lifecycle (`lib/rpc-manager.ts`)
- One `AgentSessionWrapper` per session id, keyed in `globalThis.__piSessions`
- `globalThis` survives Next.js hot-reload; plain module-level Map does not
- Idle timeout: 10 minutes. Concurrent `startRpcSession()` calls share a single start Promise (`globalThis.__piStartLocks`)
- Do not cache or share complete `AgentSessionServices`: its settings manager, resource loader, and extension runtime are mutable and cwd/session-bound. Cold startup cost is measured in the `services` stage; optimize concrete immutable discovery inputs only, never by reusing services or executing extension factories in a throwaway warmup.
- Pi SDK 1.0.0–1.2.0 仍使用单 cwd 的扩展模块缓存（三个版本的缓存段逐字一致）；`scripts/patch-pi-sdk-extension-cache.mjs` 只接受 `REVIEWED_SDK_VERSIONS` 中已复核的版本，补丁保留最近八个 cwd 的工厂模块，每个会话继续创建独立 runtime。升级 SDK 时必须复核 `extensions/loader` 并更新版本集合或移除补丁，源结构或版本不符时须拒绝安装。
- 保留 Pi SDK 原生的上下文阈值检查与自动压缩（1.0.0–1.2.0 触发条件与调用点一致，1.2.0 只是摘要输入不再包含 thinking）；升级 SDK 时须复核其压缩时机与完整上下文投影，不得重新引入已移除的 pi-web 运行中压缩补丁。

### 大会话内存控制
- 内容索引（`lib/session-content-index.ts`）使用格式 7。保留格式 6 的轮次、用量、摘要、分支吞吐量等字段，新增费用和缓存提示所需的计费、可见性与诊断摘要。旧索引第一次使用时从 JSONL 重建，后续只投影追加行。无存活 wrapper 时，`/api/sessions/[id]`、`/context` 和统计接口均走索引。按文件顺序计算缓存未命中和价格，按叶子归属预热提示，读取时再应用项目设置。已发布的索引不可原地修改，WeakMap 只保留该版本最近一个叶子的查询表、吞吐量和提示。改格式时同步检查内存、磁盘版本和 `readIndexedSessionFullView` 的所有调用方。
- 索引内存按份数（32）与总记录数（100 000）双重上限 LRU 淘汰；会话永久删除后 `deleteSessionContentIndex` 清掉磁盘索引，孤儿索引由 `pruneOrphanSessionContentIndexes` 每 30 分钟扫一次。
- 内存里同时保留的空闲 wrapper 上限 6 个（`MAX_IDLE_SESSIONS`，运行中、等待输入、有子代理、有活跃租约的会话绝不回收），空闲超时按会话文件体积缩短：≥32 MB 用 2 分钟，≥8 MB 用 5 分钟。`PI_WEB_IDLE_TIMEOUT_MS=0` 时两者都不生效。`lib/session-reader.ts` 和 `lib/session-browse-snapshot.ts` 的解析缓存同样按 32 MB 收紧。
- 免全量解析地判断「某个 /tmp 文件是否被该会话引用」时，`lib/session-file-references.ts` 按行流式扫描会话文件、先用文件名粗筛；存活 wrapper 仍直接读内存条目。

### Session first-paint loading
- 带会话 UUID 的直达链接在侧栏挂载时并行预取正文与列表摘要，由列表确认目标后再选择。预取、悬停和正常挂载使用同一个请求和版本校验机制。工作区 Git、服务器和任务的初次查询由 `useWorkspaceData` 在正文就绪后调度，用户主动展开时提前执行。运行状态、续租、工具和模型选择不等待空闲。
- 懒加载文件预览等面板可能让 React 在 Suspense 恢复显示时重跑布局副作用。`AppShell` 以 `terminalsRestored` 限制终端恢复只执行于初始化，避免旧选中项覆盖当前文件。
- Existing sessions load `/api/sessions/[id]/context` first and commit messages immediately. 切回已结束的会话时，只有 `/context` 验证文件版本与活动 leaf 均一致，才恢复有上限的页面内历史快照；不一致就丢弃。 `/details` (file path + projected branch tree) and `/state` use independent abort controllers and load afterward; details failures must not hide a valid context or runtime snapshot.
- Delayed details are identity-bound to the session id so an old tree cannot pair with a new leaf. `/details` must not read entries or build context.
- `ChatWindow` groups history into lightweight index descriptors, applies the visible window, and only then creates JSX. The window count is keyed by session id/cwd so a newly selected session cannot inherit an expanded history window from the previous session.
- [sessions.md](docs/agents/sessions.md): AgentSession lifecycle, session file reads and rewrites, SSE and running state, the chat transcript's rendering (messages, tool cards, Markdown, code, notices), the session sidebar and new-session bar, the Debug panel. Files: `lib/rpc-manager.ts`, `lib/startup-issues.ts`, `lib/session-reader.ts`, `lib/session-outline.ts`, `lib/session-outline-types.ts`, `lib/outline-headings.ts`, `lib/outline-final-answer.ts`, `lib/render-window-offset.ts`, `lib/session-fork*.ts`, `lib/session-delete.ts`, `lib/normalize.ts`, `lib/message-keys.ts`, `lib/idle-message-read.ts`, `lib/session-tree.ts`, `lib/session-ui-state*.ts`, `lib/unread-markers.ts`, `lib/user-attention.ts`, `lib/sidebar-prefs.ts`, `lib/sidebar-actions.ts`, `lib/session-links.ts`, `lib/session-search*.ts`, `lib/favicon-badge.ts`, `lib/new-session-context.ts`, `hooks/useAgentSession.ts`, `hooks/useSessionUiState.ts`, `hooks/useSidebarMotion.ts`, `hooks/useGroupDrag.ts`, `hooks/useFilesPlacement.ts`, `hooks/useResizablePanel.ts`, `app/api/agent/**`, `app/api/sessions/**` (outline included), `components/SessionSidebar.tsx`, `components/PiWebTitle.tsx`, `components/SessionTree.tsx`, `components/SidebarMenu.tsx`, `components/SidebarToast.tsx`, `components/SidebarIcons.tsx`, `components/ProjectWorktreePicker.tsx`, `components/NewSessionContextBar.tsx`, `components/WorktreeCreateForm.tsx`, `handleNewSession`, `handleSelectSession` and the bar's handlers in `components/AppShell.tsx`, `components/BranchNavigator.tsx`, `components/MessageView.tsx`, `lib/message-display.ts`, `lib/patch.ts`, `components/FileViewer.tsx`, `components/MarkdownBody.tsx`, `lib/markdown.ts`, `lib/markdown-blocks.ts`, `lib/streaming-message.ts`, `hooks/useStreamingSelector.ts`, `lib/turn-duration.ts`, `lib/tool-clock.ts`, `components/MermaidBlock.tsx`, `components/SvgBlock.tsx`, `lib/highlight-queue.ts`, `lib/prism-languages.ts`, `hooks/usePrismLanguages.ts`, `lib/session-view-cache.ts`, `components/CodemodeToolView.tsx`, `components/ExtensionStatusBar.tsx`, `components/ExtensionWidgets.tsx`, `lib/extension-ui-theme.ts`, `components/AnsiText.tsx`, `lib/transcript-notices*.ts`, `components/TranscriptNotices.tsx`, `app/api/cache-miss-notices/**`, `lib/tool-fields.ts`, `lib/debug-*.ts`, `lib/stream-client.ts`, `lib/page-stream-registry.ts`, `lib/page-debug.ts`, `lib/file-watch-registry.ts`, `components/DebugPanel.tsx`, `components/debug-panel-state.ts`.
- [tools.md](docs/agents/tools.md): tool presets and Chat only, exact system prompts, tool exposure, the codemode / tool-search / mcp built-ins, the read-only MCP policy, the Code mode and PowerShell switches. Files: `lib/tool-presets.ts`, `lib/tool-preset-preference.ts`, `lib/chat-only.ts`, `lib/exact-system-prompt.ts`, `lib/builtin-extensions.ts`, `lib/mcp-read-only-policy.ts`, `lib/codemode-settings.ts`, `lib/powershell-settings.ts`, `lib/global-settings-file.ts`, `app/api/agent/new/route.ts`, `app/api/tools/settings/route.ts`, tool selection in `lib/rpc-manager.ts`.
- [mcp-runtime.md](docs/agents/mcp-runtime.md): the per-session MCP host and `/mcp` in the composer. Files: `lib/mcp-host.ts`, `lib/mcp-transport.ts`, `lib/mcp-status.ts`, `lib/mcp-command.ts`, `lib/mcp-config-key.ts`, MCP wiring in `lib/rpc-manager.ts` and `lib/builtin-extensions.ts`, `/mcp` handling in `hooks/useAgentSession.ts`.
- [mcp-settings.md](docs/agents/mcp-settings.md): Settings › MCP: reads that run nothing, masking, row states and notices, the Code mode choice, trust, every `mcp.json` write and undo. Files: `app/api/mcp/route.ts`, `app/api/project-trust/route.ts`, `lib/mcp-config-read.ts`, `lib/mcp-config-file.ts`, `lib/mcp-override.ts`, `lib/mcp-undo.ts`, `lib/mcp-secrets.ts`, `lib/mcp-server-display.ts`, `lib/mcp-json-error.ts`, `lib/project-trust.ts`, `lib/regular-file.ts`, `lib/stacked-dialog.ts`, `lib/settings-navigation.ts`, `components/McpConfig.tsx`, `components/mcp-config-helpers.ts`, `components/ProjectTrustDialog.tsx`, `components/SettingsPanel.tsx`.
- [mcp-test-sign-in.md](docs/agents/mcp-test-sign-in.md): Settings › MCP Test and OAuth sign-in / sign-out. Files: `app/api/mcp/test/**`, `app/api/mcp/sign-in/**`, `lib/mcp-test.ts`, `lib/mcp-entry-request.ts`, `lib/mcp-status.ts`, `lib/mcp-sign-in.ts`, `lib/mcp-sign-out.ts`, `components/McpSignIn.tsx`, `components/mcp-sign-in-helpers.ts`, `components/OAuthPastePanel.tsx`.
- [mcp-add.md](docs/agents/mcp-add.md): Settings › MCP add pane and the paste importer. Files: `lib/mcp-add.ts`, `lib/mcp-import*.ts`, `lib/shell-words.ts`, fresh-folder trust in `lib/project-trust.ts`, `components/McpAddServer.tsx`, `components/mcp-add-helpers.ts`, the `add` action of `app/api/mcp/route.ts`.
- [models.md](docs/agents/models.md): default model and reasoning level, provider catalogs and credentials, `enabledModels`, the models.json editor. Files: `app/api/models/**`, `app/api/models-config/**`, `app/api/auth/**`, `lib/model-runtime.ts`, `lib/default-preferences.ts`, `lib/model-scope.ts`, `lib/enabled-models*.ts`, `lib/model-context.ts`, `lib/model-image-limits.ts`, `lib/model-provider-check.ts`, `lib/model-catalog-refresh.ts`, `lib/deferred-provider-models.ts`, `lib/provider-listing*.ts`, `components/ModelsConfig.tsx`, `components/EnabledModelsSection.tsx`, `components/ModelContextWindow.tsx`, `components/ModelSelector.tsx`, `components/SelectorRow.tsx`.
- [files-and-access.md](docs/agents/files-and-access.md): the `/api/files` allow-list (the security boundary), worktrees and project grouping, the file tree, uploads and chat drops, file previews, web password throttling. Files: `app/api/files/**`, `app/api/cwd/**`, `app/api/worktrees/**`, `app/api/file-index/**`, `app/api/web-auth/**`, `proxy.ts`, `lib/path-security.ts`, `lib/file-access.ts`, `lib/linked-directory.ts`, `lib/session-file-references*.ts`, `lib/file-tree-visibility.ts`, `lib/file-tree-expansion.ts`, `lib/file-upload-client.ts`, `lib/file-version.ts`, `lib/html-sandbox-polyfill.ts`, `lib/worktree.ts`, `lib/paths.ts`, `lib/auth-throttle.ts`, `components/ProjectWorktreePicker.tsx`, `components/NewSessionContextBar.tsx`, `components/FileExplorer.tsx`, `lib/delimited-table.ts`, `components/DelimitedTable.tsx`, the table branch of `components/FileViewer.tsx`, `hooks/useDragDrop.ts`, `components/DirectoryPicker.tsx`.
- [settings-ui.md](docs/agents/settings-ui.md): General settings, the Plugins and Skills routes, sidebar group switches, the shared `SettingsUi` blocks. Files: `app/api/plugins/**`, `app/api/skills/**`, `lib/skills-service.ts`, `components/SettingsUi.tsx`, `components/settings-ui-helpers.ts`, `components/SkillsConfig.tsx`, `components/PluginsConfig.tsx`, `hooks/useFilesPlacement.ts`; also before adding a settings section or add pane. The top bar's 工具设置 (`components/ToolSettingsDialog.tsx`, `/api/tool-settings`) is not a settings section: it edits an extension tool's own config (`lib/tool-settings.ts`, today only `/review`'s model + thinking level, written to `<agentDir>/pi-session-review/config.json`), because `/review` reads that file and a pi-web-side preference would never reach it.
- [side-sessions.md](docs/agents/side-sessions.md): side chats (ADR 0007): the fork copy, the tool allow-list, the hidden boundary message, the shared tab, usage. Files: `lib/side-session.ts`, `lib/session-fork.ts`, `lib/session-family.ts`, `lib/session-delete.ts`, `lib/session-reader.ts`, side handling in `lib/rpc-manager.ts`, `app/api/sessions/[id]/fork/route.ts`, `app/api/sessions/stats/route.ts`, `components/SessionChatPanel.tsx`, `components/TabBar.tsx`, `components/AgentSessionPanel.tsx`, `components/ChatInput.tsx`, `hooks/useAgentSession.ts`, `lib/side-chat-client.ts`, side handling in `components/AppShell.tsx`.
- [subagents.md](docs/agents/subagents.md): the built-in subagent setting, profiles, run status, completion notifications, the subagent tab, the Agents strip. Files: `lib/subagent*.ts`, `app/api/subagents/**`, `components/AgentsConfig.tsx`, `components/SessionChatPanel.tsx`, `components/AgentMiniStrip.tsx`, `lib/agent-strip-lock.ts`, `components/LockToggle.tsx`.
- [client-platform.md](docs/agents/client-platform.md): global shortcuts, the mobile keyboard and viewport, the terminal (shell, keys, paste, theme, font size), the completion sound, the launcher. Files: `hooks/useKeyboardShortcuts.ts`, `hooks/useViewportHeight.ts`, `hooks/useAudio.ts`, `lib/done-chime.ts`, `terminalShell()` in `lib/terminal-manager.ts`, `components/TerminalExtraKeys.tsx`, `lib/terminal-extra-keys.ts`, `lib/terminal-touch-paste.ts`, `lib/terminal-theme.ts`, `hooks/useTerminalTheme.ts`, `terminalFontSize()` in `hooks/useChatAppearance.ts`, the keyboard-open CSS, `bin/browser-opener.js`, the browser opening in `bin/pi-web.js`.

### Fork uses an independent file-level service
`AgentSession.fork()` mutates the active wrapper in-place, so pi-web does not call it. `lib/session-fork.ts` creates and validates the copied JSONL in an isolated staging directory, cleans staging before commit, then publishes to the real session directory with create-only atomic semantics. `rpc-manager.ts` only updates caches and returns the new id; it must not destroy or mutate the source wrapper, so persisted history can be forked while the source session is running.

### Two kinds of branching — don't confuse them
- **Fork** (“New session” on persisted user/assistant messages): creates a new independent `.jsonl` file. User-message forks stop before that message and prefill it as a draft; assistant-message forks include that response and completed tool results. Shown as a child in the sidebar tree via `parentSession`.
- **In-session branch** (Continue button / BranchNavigator): calls `navigate_tree` within the same file. Multiple entries share the same `parentId`. Switching between them calls `/api/sessions/[id]/context?leafId=`.

### Session files can be fully rewritten
`parentSession` in the header is **display metadata only** — has zero effect on chat content. Safe to `writeFileSync` the entire file (pi does this itself during migrations). Used when cascade-reparenting children on delete.

### Streaming markdown must not re-parse the whole message per frame
- 流式消息每帧都会拿到新的累积文本。整篇重解析的成本随回答长度线性增长（30KB 正文单帧约 34ms 中位、最差 69ms，浏览器还要再加 Prism 与 DOM 提交），主线程被占满时输入框按键会排在 30~70ms 的渲染任务后面，表现为打字卡顿（实测流式期间 keydown 端到端 48~64ms，最差 168ms；空闲基线 24ms）。
- `lib/streaming-markdown-blocks.ts` 只把顶层空行当切点，并避开未闭合的代码围栏、原样 HTML 块、HTML 注释、`$$` 数学块、列表与引用的续行、引用式链接和脚注定义，因此每个冻结块单独解析与整篇解析结果一致。未闭合的代码围栏交给调用方按纯文本渲染。
- `MarkdownBody` 在 `isStreaming` 时按块渲染：冻结块走 `memo` 化的 `StreamingMarkdownBlock`（props 按值稳定，字符串比较即可命中），每帧只重新解析尾部。块级 memo 依赖 `components` 身份稳定，所以渲染回调只能通过 ref 读取，不要把 `onOpenFile` 这类上游回调直接放进 `useMemo` 依赖。
- 流式期间极少数结构允许短暂不一致（还没流到定义的引用式链接/脚注、块边界上的空白文本节点），`message_end` 时 `isStreaming` 变为 false，整篇渲染是最终结果 —— 不要让流式路径成为唯一渲染路径。
- 增量扫描只保留完整行的状态，改写或回删会重建。长尾超过 4096 字符时，新增文字直接显示，累计 2048 字符或 160ms 后再排版。简单文首链接定义可随块传给解析器，后置或复杂定义仍需整段解析。

### Assistant message normalization
Pi stores toolCall blocks as `{type:"toolCall", id, name, arguments}` but `ToolCallContent` uses `{toolCallId, toolName, input}`. `normalizeAssistantMessage()` in `lib/normalize.ts` handles this and converts legacy assistant text blocks in the form `<thinking>...</thinking>` into native thinking blocks. It is called in both `session-reader.ts` (file load) and the SSE/agent-event handling logic in `hooks/useAgentSession.ts` (streaming).

### New session tool preset
Tool names are passed at session creation (`POST /api/agent/new` -> `toolNames[]`) and persisted in versioned `pi-web:tool-selection` custom entries. No entry means a legacy session and keeps Pi's default behavior; an empty array means Chat only. Chat only resolves before services are created, loads no extensions/skills/prompts/themes, and replaces Pi's base prompt with the ordered contents of Pi's discovered context files. Crossing the Chat-only boundary rebuilds the wrapper; changing between nonempty presets updates it in place. Subagents persist their active tools plus profile-level skill and extension loading switches in `resourceSnapshot`; loaded extensions cannot expose the reserved `Agent`, `get_subagent_result`, `steer_subagent`, or `stop_subagent` tools to a subagent. See `docs/adr/0002-chat-only-tool-selection.md`.

新会话按工作目录读取浏览器 `localStorage` 里的工具预设与自定义名单，旧版全局选择不迁移。已在页面打开的草稿保留自己的选择。 Existing sessions never trust that preference: the chip shows what the session recorded — `get_tool_selection` reads the active branch's `pi-web:tool-selection` entry (`null` = follow settings.json, a free-form list = 自定义), never a guess derived from the live tools, so an extension that replaces a built-in cannot turn `configured`/`full` into 自定义 by itself. Until that answer arrives (a session opened with no live wrapper) the chip shows the neutral 内置工具 label instead of the initial preset (`toolSelectionKnown` false). Preset names come from `toolPresetLabelKey()` so the menu rows and the chip share one i18n vocabulary.

团队（`lib/team-runtime.ts`）沿用同一套记录：成员的 `TeamMember.tools` 只存 4 档（`configured` / `read-only` / `default` / `full`，`lib/team-types.ts`），`configured` 不写字段也不写会话记录，其余档位在创建成员会话时用 `appendSessionToolSelection()` 钉进 `pi-web:tool-selection`。**不开放 Chat only** —— 那会让成员会话不加载扩展，团队工具（`team_send` 等）和职责提示词一起失效。团队记录只是缓存：要不要写会话以**会话当前实际选择**为准（`readTeamMemberToolNames()`），所以成员在输入栏改过工具后，Leader 再要求同一档位仍然会生效，不会被记录蒙住；反过来记录落后时也会被这次写入修正。输入栏的 `set_tools`（`app/api/agent/[id]`）改完立刻用 `syncTeamMemberToolsFromSession()` 同步记录，否则侧栏、`team_list` 与编辑表单会一直显示旧档位；Chat only（空名单）不写进记录。运行中的成员改档位被拒绝（重建实例会丢掉只排队在内存里的消息）；写入与 `startRpcSession()` 共用同一套生命周期仲裁（`getPendingRpcSessionLifecycle()`），等启动/关闭结束再应用，真正离线时才直接追加记录、且「查启动任务 + 写文件」在同一个同步片段里完成。资料校验（`validateMemberProfile()`）必须排在动会话之前，记录提交若在锁内失败（如名字被另一进程占用），回滚会话到调用前的名单（`restoreTeamMemberToolNames()`）。

成员的「当前在做什么」也走 `TeamMember.lastActivity`：`before_agent_start` 用 `extractTaskSummary()` 把触发本轮的消息写进去（自定义消息先去掉 `[团队消息 · …]` 标签行），`agent_end` 再用回答首行覆盖。所以运行中侧栏、看板与 `team_list` 读到的是当前任务，不是上一轮的结论；这正是 `TeamSidebarSection` 在有 `runningSessionIds` 时加「正在：」前缀的依据。记录写在团队文件里，侧栏靠 `?summary=1` 的轮询签名变化拿到新值，`recordMemberActivity` 不动 `updatedAt`，打开的编辑表单不会被失效。

成员的上下文维护有两个 Leader 工具（`lib/team-runtime.ts`）：`team_member_compact` 走 RPC 的 `compact` 命令给成员会话压缩历史（会话不变），`team_member_clear_context` 给成员换一个全新空白会话（`replaceTeamMemberSession()` 换绑，姓名/职责/模型/档位沿用、`paused` 原样放回，旧会话摘掉团队托管的职责快照后移入回收站，归档与换绑在同一事务内完成，也不动看板指派）。两者都拒绝 Leader 自己（它就是调用方，SDK 的 `compact()` 会先 abort 当前回合）和运行中的成员；换会话前还要先结算 `getPendingRpcSessionLifecycle()` 并 `shutdown()` 旧实例，因为只在内存里的排队消息会随实例消失。换会话会打开「消息已按旧会话 ID 捕获、投递前成员却换了会话」的窗口，所以 `assertTeamMemberActiveBeforeDeliver()` 除暂停与成员归属外还要比对捕获时的 `sessionId`（`resumeTeamMember` / `sendTeamMessage` / 审核通知三处都传），不一致就报错退回发送方，绝不把消息写进已被弃用的对话。

### Session-level Shadow Mind toggle
The top bar Shadow switch controls only the current session. `lib/shadow-session-setting.ts` is the single source of truth: it persists `pi-web-shadow-mind-state` custom entries, restores disabled state after wrapper/runtime reload, serializes concurrent pause/resume requests with last-write-wins semantics, and treats a missing optional Shadow extension as unavailable instead of failing session startup. Both the top-bar control and Web `/shadow pause|resume` paths must use `set_shadow_mind_enabled`; never infer state from the extension status text or call the extension command through a second unpersisted path. Unsent sessions are keyed by cwd in `AppShell`; `lib/pending-new-session.ts` owns their reducer and exhaustive UI projection, while `lib/new-session-materialization-client.ts` deduplicates create/finalize requests across `ChatWindow` remounts. pi-web 的所有会话默认关闭 Shadow：没有 `pi-web-shadow-mind-state` entry 即关闭（`readSessionShadowMindEnabled` 和索引同口径），扩展绑定后由 wrapper 的 `restoreAfterRuntimeReset` 暂停，不写 entry、不发请求，也不让创建流程等待绑定。只有用户显式打开才发送开启请求（`shadowMindEnabled: true` -> `enableShadowAtStartup`），扩展缺失时跳过而不算初始化失败。这也改变了从未记录过开关的旧会话：它们同样按关闭处理。 Post-start failures retain the real session id and retry the idempotent `finalize-existing` operation only after canonical cwd/session identity validation.

开关同时决定模型能否看到 pi-shadow-mind 自己的管理工具（`list_shadows`、`create_shadow`、`update_shadow`、`enable_shadow`、`disable_shadow`、`delete_shadow`、`get_shadow_config`、`update_shadow_config`）：`ShadowSessionSetting` 每次应用或恢复后调用 host 的 `onApplied`，wrapper 的 `syncShadowMindTools()` 按 `sourceInfo` 识别这些工具，关闭时从激活工具里移除，开启时加回；`setActiveToolSelection()` 在开关关闭时再过滤一次，所以 `set_tools`、reload、树导航都不会把它们带回来。工具可见性不单独持久化，以开关 entry 为准；扩展绑定前（`get_tools` 不触发绑定）仍显示为激活，任何 prompt 都会先等绑定。Chat only 与子代理不处理。

历史开关通过 `/context` 的 `shadowMindEnabled` 返回；索引格式 5 保留整个文件最后一次有效开关，不能只读取当前页或当前分支。前端在 runtime 缺失或扩展初始化期间保留历史值、禁用交互，就绪的 runtime/SSE/用户操作优先于延迟历史响应；切换会话不得继承上一会话的开关。

新会话 `ensure_session` 使用两阶段创建：`create` 只返回 `runtime-created` 与真实 session id，不等待扩展审批；前端进入 `initializing`，接管 id 并连接 SSE 后，再调用 `finalize-existing` 应用 Shadow 预设及读取完整状态。只有 `ready` 才解锁模型和发送控件。扩展审批仍需用户明确确认，不得自动批准或通过全局配置绕过。切换页面后重新挂载须恢复同一个 runtime 的 SSE 和初始化请求，失败重试不得创建第二个会话。已创建但尚未发送的新会话切换模型必须先等待服务端成功，再提交选择器状态；失败保留原选择并显示错误。

### 新会话首条消息由服务端接管
扩展 `session_start` 可能要很久（建索引、等审批），这段等待不能押在页面请求上，否则切换页面就会放弃发送、会话也不在侧栏。`staged` 状态发送首条消息时，`useAgentSession` 只等创建 runtime，随后 `POST /api/agent/new`（`operation: "submit-first-prompt"`）立即返回；`AgentSessionWrapper.submitFirstPrompt()` 先写入会话文件，把消息放进 `parkedDuringCompaction` 作为队列行（Stop、移回、`get_state` 都复用这条路径），再在后台无期限等待绑定和初始化，完成后走普通 `send({ type: "prompt" })`，所以 MCP 准备等都照常执行。同一 wrapper 只接受一次，响应丢失后的重试不会重复发送。初始化失败时消息留在队列行并广播 `prompt_error`，不静默丢弃。发送途中已切走时调用 `onSessionCreatedInBackground`：只清理待创建状态并刷新侧栏，不把用户拉回；只有用户又回到了同目录的新会话页才进入该会话。`/api/agent/running` 的 `startingSessions` 驱动侧栏“创建会话中”。这里不能调 `set_tools`：创建时已带同样的工具集，而运行中切工具会被拒绝。

### 会话观察员已下线
内置会话观察员（顶栏「观察」、`observer_checklist` 工具、交互记录）连同 `lib/session-observer*.ts`、`observer-checklist*.ts`、四个面板组件与相关 i18n 已整体删除，会话文件里的 `pi-web:session-observer` 记录与旧索引里的 `observerEnabledBySession` 字段只在读取时被忽略。要恢复只能从 git 历史里取回。

### Fork 只复制压缩之后的历史

`lib/session-fork-truncate.ts`：Fork（含 clone 与侧聊复制）对 ≥32 MB 的会话只复制「最新压缩条目 + 从 `firstKeptEntryId` 起的保留段 + 压缩之后的条目」，因为 `buildContextEntries()` 的投影本来就只有这一段。400 MB 级会话从整份投影的实测 2.9 GB 堆降到几十 MB，模型看到的内容不变。

- 截断点在存活 `SessionManager` 里算（`planForkCut(getBranch(leafId))`），`rpc-manager` 的 `fork` / `fork_branch` / `clone` 与侧聊路由把 `entries` + `cut` 传给 `createForkedSession()` / `createClonedSession()` / `createSideSession()`；给了 `entries` 就不再 `SessionManager.open()` 源文件（那是另一个 650 MB）。
- 截断源是一个临时文件（`tmpdir`）：源 header + 补写的会话级条目 + 保留段原样复制，保留段首条重新挂到补写链尾。压缩条目留在原位置，`firstKeptEntryId` 不变。
- 补写取值有两条规则，不能混：`session_info`、`pi-web:tool-selection`、fast/shadow 状态按**文件顺序**取最后一次（它们的读取方就是整份扫描），`model_change` / `thinking_level_change` 必须按**目标叶子所在分支**取（`forkPlanFor()`）——按文件顺序会继承用户在另一条分支上换过的模型与思考强度，压缩条目的存在性和工具调用校验都发现不了。首末行读取（`readHeadLinesSync` / `readLastLineSync`）按整行拼 Buffer 再解码并逐块回读，跨块多字节字符不会被替换字符破坏，末条记录超过读取窗口也不会被误判成残缺 JSON。
- 安全网：截断后 `getBranch(leafId)` 必须仍包含那个压缩条目，否则退回整份复制（`ForkTruncationMismatch`）；`scanForkSource()` 找不到 `firstKeptEntryId` 那一行也直接退回。阈值与收益判断在 `shouldTruncateFork()`。
- 发布改成文件级：暂存文件直接 `chmod 0600` + `link()` 到最终路径（create-only 原子，语义同 `writePrivateFileCreateAtomicSync`），不再 `readFileSync` 成字符串再写一遍；`serializeSession()` 的回退路径也改成逐行写。校验对 >32 MB 的文件只核对首行 header 与末行，不做第二次全量解析。
- 语义取舍：新会话看不到压缩之前的原始消息（只剩摘要卡片 + 保留段），源会话不动。这是静默行为，UI 不额外提示。

### 顶栏按钮与「刷新」
顶栏所有会话控件统一是「图标 + 文字」（桌面 14px 图标、`更多` 菜单 16px），不再有只有图标的会话按钮；智能体入口带名称与计数（行内计数徽标自己 `position: relative` 当定位容器，里面那圈运行动画才不会以整个按钮为基准跑偏），调试按钮也带文字。全带图标后桌面窄窗口放不下，`.app-top-bar` 改为横向滚动（滚动条隐藏），不能靠裁掉右侧控件。移动端主行是「刷新、统计、大纲、更多」四个方图标位，智能体收在「更多」菜单里（`hideAgents` 已删除）。

「刷新」= 真重开一次，但不是重新挂载：先走回到前台那条补读（`resumeForegroundSession()`，认得发送中的乐观气泡、读取期间落地的实时消息和流式气泡收尾），空闲时再复用挂载那条 `loadSession(sid, false, true, { validateView: true, guardLiveMessages: true, guardSendToken })`（整页替换、重读分支树、预读运行态），最后 `closeEvents()` + `ensureConnectedRef` 强制重建 SSE，让扩展状态与待处理问卷重新回放（不等它，建连超时 30 秒）。整页这次必须和补读一样设防：`agentRunningRef` 只在请求前拦一次，读取期间用户发送或实时消息落地时服务端那份已经落后，不加 `guardLiveMessages`/`guardSendToken` 就会把气泡和新消息一起盖掉；提交成功后再用 `restoreOptimisticBubble` 把磁盘上还没有的气泡按位置接回末尾。读之前先 `invalidateSessionContext(sid)` + `deleteSessionViewSnapshot(sid)`：留着服务端浏览缓存会按 `If-None-Match` 拿到 304、留着页面视图快照会在版本与活动 leaf 一致时直接复用本地那份 messages，两条都会让「刷新」看起来一点没动，本地视图被弄脏时也永远救不回来。丢掉之后这一读整页按磁盘重新投影，`ChatWindow` 的窗口也随之重建、阅读位置回到最新。`loaded` 为假（失败、取消、被外部写入挡住、判定过期）时返回 `false`，既不重连也不收回历史窗口。运行中只做补读，不整页替换：那一轮还在流式输出，替换消息会和它抢同一份视图。runtime 已回收（`/state` 的 `alive: false`）时仍要建连——状态查询不会启动它，扩展状态与用量都等 `connected` 才读得到，排期走 `refreshConnectTimerRef` 延迟一次并在卸载时收回。真重开了整页时（`refreshSession()` 返回 `true`）`ChatWindow` 才把 `renderWindow` 收回默认页数，否则翻出来的几百条会继续挂在旧窗口里。不显示加载骨架——组件还挂着，整块盖成「正在载入」比补读更突兀。回到前台仍是轻量补读，两条不能互换（补读只追加并保留滚动位置与展开的窗口）。读取入口在聊天子树里，经 `ChatWindow` 的 `onSessionRefreshChange` 登记到 `AppShell` 的 `sessionRefreshRef`（卸载时收回，登记的是包过 `refreshSession` 的 `refreshSessionView`），按钮的转圈等这次读取的 Promise 结算，最长 15 秒兜底（这里只限制转圈时间，运行状态读取和上下文读取各自有 15 秒和 30 秒期限）。没有已存会话时不显示。按钮本身也要把这段时间说出来：读取常常三四十毫秒就结束，所以转圈至少留 500ms（`REFRESH_MIN_SPIN_MS`），完成后换成对勾再留 1.4s（`REFRESH_DONE_MS`）；进行中只加 `aria-disabled` + `is-busy` 压暗，不用 `disabled`——禁用一个刚被点过的按钮会把键盘焦点丢给页面。对勾只属于「真的重开过」：读取入口 `ChatWindow.refreshSessionView` 把 `refreshSession()` 的布尔值原样交回顶栏（`ChatWindow.onSessionRefreshChange` → `AppShell.sessionRefreshRef` → `AppTopBar` 的 `session.onRefresh`），`false`（读取失败、外部写入挡住、判定过期、运行中只补读）或抛错都只收转圈、不给对勾，15 秒上限那条路径同样不给。

### 顶栏补充提示词
`lib/system-prompt-addon.ts`：`<agentDir>/pi-web-system-prompt-addon.json` 只存新会话的默认内容；会话开始（首条消息或第一次在该会话操作）时复制到 `pi-web-system-prompt-addon-sessions/<id>.json`，此后开关（默认关闭）和内容只读写这份快照，全局和其他会话的修改都影响不到它。已有会话修改补充提示词只更新自己的快照，不覆写全局默认；只有新会话（无 sessionId）才读写全局默认。不写会话 JSONL。未创建的新会话把开关按 cwd 暂存在页面（`lib/system-prompt-addon-client.ts`），`createNewSessionRuntime` 拿到真实 id 后先写入再返回，首条消息不会抢在开关之前。

实际注入在独立扩展 [pi-system-prompt-addon](https://github.com/sleepinginsummer/pi-system-prompt-addon)：`context_with_system` 每次模型调用前读快照，运行途中的修改下一次调用即生效，不进 transcript。pi-web 只有界面和读写，磁盘格式两边共用，改格式要一起改。扩展未安装、Chat only（不加载扩展）和子代理不会注入；`get_state` 的 `systemPrompt`（顶栏“系统”面板）按扩展是否实际加载决定是否拼接，查看不生成快照。

### Session-level OpenAI Fast mode
`lib/fast-session-setting.ts` is the single source of truth for the session Fast preference. `lib/fast-mode.ts` contains only pure key/protocol/clone logic; model-level Priority capability declarations are stored by `lib/model-capabilities.ts` in `~/.pi/agent/pi-web-model-capabilities.json` because the SDK validates `models.json` strictly and sampling parameters are forwarded upstream. The ModelsConfig API temporarily merges this capability as `fast: true` for the form, strips it before writing `models.json`, and rebuilds the sidecar keys from the current model snapshot so deleted or renamed models leave no stale entries. `lib/models-config-commit.ts` is the only paired persistence/read boundary: PUT holds a `proper-lockfile` cross-process lock across snapshot, both atomic writes, and lock-owned rollback; GET takes the same lock only long enough to read immutable file contents and compute a generation hash. Slow SDK/extension catalog creation runs outside the lock and validates generation afterward without repeating side effects. Each `AgentSessionWrapper` atomically owns an immutable runtime snapshot containing one catalog resolver, its same-lifecycle Fast capability set, and a runtime generation; reload installs the whole snapshot once. 旧 generation 的普通 Fast 开关或恢复任务直接失效；显式选模遇到旧 generation 或 runtimeReloadsInProgress > 0 时必须抛错并提示重试，不能报告未应用的选择成功。reloadRuntime 在首次 await 前递增计数并在 finally 递减，独立队列串行读取快照、复核存活/磁盘、SDK 生命周期和快照安装；共享 beforeSessionStart 在旧 shutdown 完成且 runner 失效之后清理状态/组件，再转交调用方回调（不能提前读快照或提前清理组件），覆盖失败与排队重载。启动前回调先清旧组件再检查磁盘；资源加载失败导致回调未运行时，通过旧 runner 公开上下文 getter 检查失效后补清理，SDK 开始前失败保留有效组件。清理通过现有 setWidget/setStatus 逐项广播删除，覆盖数组和工厂 widget；先释放组件再删状态，不依赖 /reload 成功后的快照刷新。启动选模遇到带 retryable/code 标记的临时重载冲突，在模型偏好队列外等重载结束后重新应用目标，不写成永久 startupModelSwitchError；每次重试继续核对手动选模版本。无变化重选也必须在提前返回前检查重载状态。SDK 重载作用域内的公开 append* 入口每次同步复核存活/磁盘，钩子异常即使被 SDK 吞掉，也要向重载调用方返回首个冲突并在结束后恢复方法。后台 ctx.compact 可晚于重载返回，appendCompaction 必须在 manager 生命周期持续检查可写性，通过 SDK onError 报告提交冲突。鉴权守卫的公共可写性检查必须覆盖所有成功鉴权；只有本次选模的首次鉴权执行专属的版本检查和回滚捕获。 Fast requires either the built-in OpenAI provider or an explicit model capability declaration plus `api: "openai-responses"` or `api: "openai-completions"`; OpenAI-compatible transport alone is insufficient. The setting persists `pi-web-fast-mode-state` custom entries and serializes toggle/model-switch/reload application with last-write-wins semantics. 不得修改目录模型或原模型对象。Fast 使用含独立 `compat`/`samplingParams` 的会话私有副本：同身份切换先鉴权和复核磁盘，成功保存 Fast 状态后同步替换 Agent state.model，不调用 SDK setModel、不重新定档，避免失败后历史中留下默认档位；真正切换模型身份仍用 SDK setModel。 Disabling Fast must rebuild from the captured catalog resolver so an explicitly configured base `service_tier` is restored.

### Model defaults for new sessions
`GET /api/models` returns `defaultModel` read from `~/.pi/agent/settings.json`. `ChatWindow` pre-selects this on mount for new sessions. Explicit browser model/thinking selections are applied atomically during AgentSession construction, then `lib/startup-preferences.ts` persists their effective values without replaying `set_model`/`set_thinking_level`; implicit `enabledModels` fallbacks and thinking pins are not persisted.

### `enabledModels` scoping
- `/api/models/enabled` 通过独立事务锁串行化读取、编辑和写入，并在锁内新建 SDK `SettingsManager`；不能在调用 SDK 时外层再锁 `settings.json`，否则会与 SDK 自身文件锁冲突。
The `enabledModels` setting uses pi's `--models` syntax: minimatch globs against `provider/modelId` or a bare `modelId`, fuzzy matching for non-glob patterns, and an optional `:thinkingLevel` suffix. Never compare those patterns as literal strings — `lib/model-scope.ts` delegates to the SDK's `resolveModelScopeWithDiagnostics()` so pi-web and the TUI agree on the visible model list, and falls back to all available models when patterns resolve to nothing. `startRpcSession()` resolves that scope before creating an AgentSession and passes the selected initial model, thinking pin, and SDK-native `scopedModels` atomically; `GET /api/models` reuses the helper only for selector data, `thinkingLevelPins`, and `modelScopeWarnings` display.

- `/context` 和 `/details` 在读取存活 wrapper 前检查外部 JSONL 追加：空闲时淘汰旧 wrapper，运行中返回 409，不展示旧 leaf；仅允许停止与只读控制命令。新 wrapper 在启动后的实际命令派发前复查磁盘；文件版本变化时逐条核对 JSONL 与内存，连同 ID 重写也不能误认为未变。尾部读取工具能按需越过 64 KB，但 wrapper 新鲜度边界以完整文件校验为准。
- 核对分两层（`lib/session-disk-freshness.ts`）：超过 2MB 的文件在同 inode、严格变长、首行 header 未变、已验证 EOF 前 64 KB 逐字节未动且新增区间逐条对上内存时走增量路径，只读新增字节（107MB 实测 973ms -> 1ms，外部追加判 `changed` 1ms）；其余情况一律全量核对。路径取舍只在 `inspect()` 一处决定（版本短路 + `canSkipPrefixVerification()` 的字节/时间预算），两条路径共用 `compareJsonlEntryLines`/`compareHeaderLine` 的比对规则（空行、pi-web 登记的改写都必须一致），改边界时不要各改一份。增量路径不重读前缀，但跳过是有预算的：累计追加超过 `maxDeferredPrefixBytes`（默认 8MB）或距上次全量核对超过 `maxDeferredPrefixMs`（默认 5 分钟）时强制回到全量，因此「64 KB 窗口之外的原地改写」最迟在这个界线内被发现，不会一直漏检——这两个界线可以注入更小的值以便覆盖边界，`retainedPrefixBytes()` 用来断言保留的字节不随文件增长（`tail` 必须 `Buffer.from` 复制，`subarray` 会共享整个文件缓冲区）。
- pi-web 自己绕开 wrapper 改写文件（当前只有删除父会话时的级联 `parentSession` 重写）必须在同一个循环里对存活 wrapper 调 `adoptSelfAuthoredFileRewrite()`（`DELETE /api/sessions/[id]` -> `AgentSessionWrapper` -> `SessionDiskInspector`）：只登记被改写的那一行，其余内容照旧逐条严格比对，登记后作废上次校验结果并重跑一次全量核对。不登记的话，正在运行的分叉会话会把自己人写的文件判成外部修改并一直 409。
- 通过存活 wrapper 写 `session_info` 之前必须先确认 `diskFreshness() === "current"`：外部手工改名会让 wrapper 内存里的名称过期，拿过期名称当基线会把用户刚写的名字覆盖掉（`lib/session-info-writer.ts` 的 `stale` 语义）。自动命名遇到 `stale` 必须放弃，显式重命名（PATCH）遇到 `stale` 退回文件级写入，让落后的 wrapper 在下次读取时被淘汰重建。热更新/升级前创建的 wrapper 没有 `AgentSessionWrapper.appendSessionInfoName`，写入边界必须退回用它的 `inner.sessionManager.appendSessionInfo()` 并失效列表缓存（两者效果相同，直接调用新方法会对旧实例抛 TypeError）。
- 客户端侧 `session_external_write` 的重试等待只能跟随**请求自身**的 signal（`init.signal`），不能用调用方的 signal：可缓存读取由多个调用方共用一次请求，用调用方的 signal 会变成「一个调用方取消，所有人的重试一起被取消」，单个调用方的取消语义归 `waitForConsumer()`。
- 这类冲突的 409 统一带 `code: "session_external_write"`（`lib/session-external-write.ts` 是唯一契约来源，agent 命令路由、`/context`、`/details` 和强制刷新共用）。客户端把它当可恢复状态：`lib/session-load-client.ts` 自动重试一次，仍失败则由 `useAgentSession` 保留已有消息并给提示，只有无内容可保留时才回退整窗错误页。
- `lib/session-message-persistence.ts` 在主会话和内置子代理的 SDK 保存入口，按 JSONL 序列化规则复制最终工具结果、扩展自定义 entry 的 `data` 和扩展消息的 `content`/`details`。插件保存后再原地修改对象（例如 hashline 批次中止标记、pi-goal 的 `goal-state` 引用活动 goal 后每轮累加用量）不得污染已保存的内存历史；不能通过忽略 `details` 或放宽完整文件比较来规避 409。

### 运行中止与扩展延迟注册的 provider（上游 v0.11.0）
- SDK 1.1 的 `agent_settled.aborted` 由 wrapper 记入 `lastRunAborted`，`prompt_done` 在被停止时带 `aborted: true`。客户端在 `useAgentSession` 中把它写入 `RunCompletion.aborted`，`useCompletionEffects` 对被停止的运行不播放提示音、不发通知（任一客户端的 Stop/Esc 都算），与本机手动停止的通知抑制并存。fork 不使用服务端 `onAgentRunComplete` 推送。
- `lib/deferred-provider-models.ts` 记住扩展只在 `session_start` 注册的 provider 模型，`/api/models` 用它补全列表；`startRpcSession()` 遇到这类模型时以默认模型创建，绑定完成后再切换。切换必须通过 `trackStartupModelSwitch()` 跟随 `whenExtensionsBound()` 的真实绑定生命周期，且仅在会话尚未运行时执行，不能在 create 阶段 `await`，否则新会话两阶段创建会被扩展审批阻塞。`waitUntilReady()` / 请求级等待的超时只拒绝当前调用，不能作为后台切模任务的失败。

### SSE reconnect on page refresh mid-stream
On `ChatWindow` mount, `GET /api/agent/[id]` is called. If `state.isStreaming === true`, SSE is reconnected automatically. `thinkingLevel` and `isCompacting` are also synced from this response.

Active `ask_user_question` tool starts are retained by `AgentSessionWrapper` for the wrapper lifetime. A new SSE listener receives those starts before pending extension UI requests so a multi-question ask is reconstructed before its first per-question `select` request. Replaying the same tool-call id must preserve the mounted questionnaire state and its request deduplication state so transient reconnects cannot erase answers or duplicate queued questions.

### 排队消息附件与移回
- `lib/queued-messages.ts` 是队列 SSE、运行状态和 `clear_queue` 的统一契约，每条消息包含文字和完整 base64 图片；输入框显示图片数量，移回时同时恢复文字、图片及已有草稿。
- `lib/agent-message-queue.ts` 将 Pi agent-core（1.0.0–1.2.0 的 `agent.js` 逐字一致）的内部 `steeringQueue.messages` / `followUpQueue.messages` 只读依赖隔离在单一边界，结构不兼容时在清空前报错。SDK 的纯文本 getter 和单批 `peekQueuedMessages()` 不能用于移回；以真实队列为准，避免重复移回已 drain 的消息。升级 SDK 必须复核此适配器并运行其集成测试。
- Stop 后 SDK 不再消费自己的队列（`_agentRunAbortRequested` 跳过 post-run 的 `agent.continue()`），而 Stop 又会触发空闲关闭，留在队列里的消息会一直卡着，最终丢失。`abort` 命令等运行停下后把 SDK 队列连同压缩期间暂存的提示一起返回，由 `useAgentSession` 放回输入框，与 TUI 一致。`abortForUiFailure` 这类内部中止拿不到返回值，必须带 `keepQueue: true`。
- SDK 在真实入队之前广播 `queue_update`，wrapper 延迟到 microtask 读取完整队列；用户 `message_start` 也同步实际队列，覆盖纯图片消息无法被 SDK 文字匹配移除的情况。
- `steer` / `follow_up` 只在 `inner.isStreaming` 为真、且没有扩展命令在跑时才真正入队：pi 的 `agent.steeringQueue` / `followUpQueue` 只由运行中的回合消费，命令执行期间没有回合，消息会一直留在队列里；有回合时它的下一批次又会在命令结束前就把消息消费掉（`/review` 还在跑，模型已经答了这条消息）。两种情况 wrapper 都改走 `prompt` 分支，由那里排队等命令返回；客户端可以照常把运行中的消息交给这两个命令，不必另加判断。
- 扩展命令（`/review`）执行期间发来的消息不直接开跑：没有回合时 pi 会另起一轮与命令并行，有回合时那一轮的下一批次也会先消费它，模型因而在审查还没结束时先答了这条消息。wrapper 一律把它停进 `parkedDuringCompaction`（与压缩期间被拒的提示同一列表，普通发送按引导行、`follow_up` 按后续行显示），命令返回时 `forgetRunningCommand()` 触发 `flushParkedWhenIdle()` 派发；`agent_settled` 后同样会补一次。命令本身从不排队：`/review cancel` 必须立刻到达处理器。
- 派发是 FIFO 的，所以提交顺序也要靠队列守住：回合还在跑、队列里又有没派发的普通消息时，新提交同样排到它们后面（`hasParkedUserMessage()`），否则后发的 B 直接进 pi 的队列，会被这一轮先消费，早就在等的 A 反而后到。只在回合进行中这样排队——没有回合也没有命令时没有即将到来的派发点，排进去会一起卡住。队列检查只读停放时记下的 `command` 字段，不展开消息文本——`/skill:` 的展开会同步读技能文件，文件在等待期间被删掉时会抛错，连无关的普通提交都会被拒（从 `prompt` 入口还会留下未结算的令牌，所以派发前的异常也要结算）。提交顺序最终靠提交锁保证：`steer` / `follow_up` 一律走 `prompt` 分支，锁持有到 pi 确认接收（`preflightResult`），不再有直通 `inner.steer()` / `inner.followUp()` 的快路径——异步 `input` 钩子会让前一条提交迟迟进不了队列，快路径就会让它被后来的消息插队。这两个类型在 `send()` 入口就归一成带 `streamingBehavior` 的 `prompt`，不再递归调用 `send()`：递归会让同一条提交多等一次扩展绑定和模型初始化，后到的普通提示只等一次反而先拿到锁（流式回合里 B 排到了先提交的 A 前面）。每条提交因此只做一次启动等待，只经过一个排锁入口。
- Stop 也要管「已派发、pi 还没接收」的提交：消息停在 pi 的异步 `input` 钩子里时不在任何队列中，Stop 撤不回它；钩子返回时回合已经停下，pi 会为它另起一轮，先把用户消息写进会话记录再调模型——用户点过 Stop，消息却发了，还会和退回输入框的草稿重复成两条。`lib/submit-guard.ts` 的内联扩展是 `input` 的最后一道（内联扩展总排在发现的扩展之后）：`stopEpoch` 每次真正停下一轮就加一，两条派发路径（直接提交与暂存派发）派发前 `begin()` 记下当时的值，Stop 调 `cancelInFlight()`，守卫对照来源 `rpc` 返回 `handled`，pi 于是既不写记录也不开回合。认人凭的是「谁的提交」而不是正文：前面的钩子可以用 `transform` 改写正文，比对文字正好漏掉这种提交，而提交锁保证同一时刻只有一条派发在 pi 手里，pi 也只为它发出一次 `input`。之后按「没有发出」收尾：直接提交拒绝 POST（`prompt_rejected` + `accepted: false`）把草稿还给输入框，暂存派发带着 `recallOnly` 重新入队（`parkDuringCompaction`）——这类行只等用户「移回」，`flushParkedPrompts()` 的自动派发（回合结束、压缩结束）一律跳过它，否则下一轮结束就会把用户取消过的消息再发一次；两种都不发 `prompt_done`。等提交锁的提交也算在内：代次在 `send()` 入口就记下，拿到提交锁后再比一次，期间发生的 Stop 同样按「没有发出」拒绝（`StoppedBeforeDispatchError`，路由回 `prompt_rejected`），否则它会在旧回合结束、锁释放后才读到新代次，被当成 Stop 之后的新提交发出去；拿到锁之后、真正派发之前（例如在等 MCP 连接）再比一次，那条同样是 Stop 之前发的，排队等于替用户留着以后再发。首条消息（`submitFirstPrompt` → `deliverFirstPrompt`）出队后才调 `send()`，被这样拒绝时它的通用失败处理会重新入队，所以那里要按错误类型标成 `recallOnly`，否则下一轮结束的 flush 会替用户把首条消息发出去；等 MCP 连接时被 Stop 中止的那条也抛同一个 `StoppedBeforeDispatchError`（只换提示文案），否则首条消息照样会漏过这道判断。只等「移回」的行重新入队时要先 `settleParked()` 结算令牌：它不会自己派发，留着令牌会让会话一直报运行中，还挡住 bash、克隆等操作；正文只存在内存里，所以 `isIdleEvictable()`、空闲回收的定时器、外部写入淘汰（`evictIfDiskAhead()`）和会重建实例的工具切换（`setRpcSessionTools()`）都要先看这个队列：淘汰等同丢掉正文，工具切换则直接拒绝并请用户先「移回」。淘汰不了就意味着 `/context` 会一直 409：刷新或冷打开时没有旧内容可保留，`ChatWindow` 的错误页因此保留一个取回入口（`blockedRecall` 由 `get_state` 读出，`handleRecallBlockedQueue()` 用 `clear_queue` 把正文和附件放进草稿，再清掉错误并重新加载）——`get_state` 与 `clear_queue` 都在外部写入后仍可执行的命令里。取回之后草稿就是正文唯一的一份（草稿存储只在页面内存里），所以重读再失败时不能把它当作普通的加载错误：`recalledPending` 保留「已取回」状态，错误页给的是只重试读取的按钮（`handleRetryBlockedLoad()`）并明确「请不要刷新」；`clear_queue` 本身失败时原因写进 `recallError` 显示在错误页上，不能只丢给错误页之外的 NoticeShelf。这个恢复状态还要按会话 ID 记在草稿存储里（`markDraftRestorePending()` / `hasPendingDraftRestore()` / `clearDraftRestorePending()`）：切走再切回来会重新挂载 `ChatWindow`，只放组件状态会丢；取回请求可能在切走再切回之后才返回，所以正文一律先写存储再通知：`notifyRecalledDraft()` 送达该会话当前挂载的输入框（`ChatInput` 用 `subscribeRecalledDraft()` 并进自己的输入框，并在订阅生效前按取回版本（`recallRevision()`）补收一次——投递落在「读完初始草稿」与「订阅生效」之间时不会补发，否则首次写回会用旧内容覆盖它；这里不能用恢复标记，那个标记在上下文加载成功（含补页提交）时就被清掉，正好漏掉这种投递；补收之后这一帧的渲染值仍是旧的，所以写回整份草稿的那处 effect 还要按引用比对附件），`markDraftRestorePending()` 同时通知该会话的 `useAgentSession`（`subscribeDraftRestore()`）：输入框此时可能根本没挂载（加载失败只有错误页），由它把 `recalledPending` 打开、清掉过期的队列提示，错误页才会给出应用内重试而不是那句「刷新」；同一处还要递增 `blockedRecallRequestRef`，让还没回来的 `get_state` 结果作废，否则它会把已经清空的队列写回去、重新盖住「草稿只存在本页」的提示；通过代号校验的查询结果则要**始终**写回（空队列写 `null`），否则另一个标签页已经取回时，本页会继续显示旧数量和失效的「移回」。队列状态还按 `queueStateGenerationRef` 校验：`loadSession` 开头的 `/state` 预读可能采集于取回之前、返回于重读之后，`applyRuntimeState(state, usage, { queue })` 用这个代次决定要不要写 `queuedMessages`，取回成功、取回通知（`subscribeDraftRestore` 回调，顺带清空输入框里的队列）与每轮加载都会推进它；SSE 建连后那次补读同样在发起时记代次；`queue_update` 实时事件也会推进代次，让在途的补读与重查作废。状态请求**失败**时不重置运行状态（只记日志）：成功快照与实时事件才是运行状态的来源，按「没有状态」投影会清掉它们刚设好的压缩与命令状态（正在压缩时输入栏会失去「停止压缩」按钮），而队列代次校验挡不住这种情形——压缩事件与建连补读都不推进队列代次。错误页的「移回」入口读的是 `blockedRecall`，所以实时 `queue_update` 与取回后的补查都要同时写它（空队列写 `null`）：通知可能晚于「取回之后新入队的消息」，而发起方已卸载、不会再重读，只更新 `queuedMessages` 的话错误页会既没有入口也无法刷新。错误页那次 `/state` 探查除了 `blockedRecallRequestRef` 还要校验 `queueStateGenerationRef`：实时事件只推进后者，否则「取样于新消息之前、返回于 `queue_update` 之后」的旧空队列会把刚显示的入口清掉。压缩状态另有 `compactionEpochRef`（`compaction_start` / `compaction_end` 推进）与运行态快照的读取序号（`runtimeReadSeqRef` / `lastAppliedRuntimeSeqRef`）：预读快照只应用**一次**（加载结束时不再投影一遍），并且只有代次未变、且自己比已提交的序号更新时才写 `isCompacting`。只靠代次不够——压缩可能发生在预读取样之后、SSE 开始监听之前，那时没有任何事件推进代次，建连补读先写入 `true`，随后返回的旧预读仍会写 `false`，输入栏的「停止压缩」随之消失。队列同理：**每一次**运行态快照（运行中的轮询对账、`prompt_done` 后的核对、绑定等待期的轮询、挂载接管、`set_tools` 后的刷新、新会话创建后的读取、加载的预读）都在发请求前取一份读取坐标（`beginRuntimeRead()`），回来时经 `applyRuntimeSnapshot()` 按坐标投影，迟到的快照不写队列、压缩状态和思考强度。队列除了代次还要比读取序号：断线期间错过的 `queue_update` 不会推进代次，只比代次的话「取到空队列、重连补读已经显示了新队列、它才回来」的对账响应仍会把队列行清掉。少了这层，命令运行中每几秒一次的轮询对账会拿「入队之前取样、入队之后返回」的 `/state` 把刚显示的队列行清掉——服务端还留着它，用户看到的就是「消息没了」，一直等到命令结束派发才重新出现。建连补读也走同一个入口（`beginRuntimeRead()` + `applyRuntimeSnapshot()`）：它自己的坐标就在建连那一刻取，因此「补读说空闲」同样写成最新结论——否则命令在预读之后结束、补读先拿到空闲时，加载完成仍会按旧预读再开一个 `running_command` 回合。`restoreRuntimeFromLoad()` 只在快照仍然有效、且界面还没有接管主回合时执行：重试的预读可能采到命令在跑，而加载期间命令已经结束、后续消息开始流式输出——此时再 `enterMainRun` 会把阶段改回「执行命令中」并清掉正在渲染的回复。思考强度同时受三重保护：运行态快照用同一个读取序号（`applyRuntimeState(..., { thinking })`），迟到的预读不许把档位写回旧值；读取坐标还记下用户档位选择的版本（`thinkingChoiceRevisionRef`），每次改档记下自己的版本（发送前 `+1`），确认时只有它仍是最新一次选择才落地并再 `+1`——连续选择 A、B 时，迟到的 A 确认既不改界面也不推进版本（否则 B 之后发出的读取会全部失效，界面停在 A 而运行时用的是 B）。最新一次选择**失败**时界面还停在没生效的档位上：等在途改档请求全部结算后按只读的 `/state`（`fetchRuntimeState`，不能用 POST `get_state`——它会为一个已关闭的会话重启 runtime）补读服务端实际档位，**只**回填思考档位（整份快照还会写 Fast 等字段，用户刚确认的设置会被更早的取样盖回去），已采纳的读取序号按字段各记一份（整份快照、队列、思考档位），一份只更新档位的补读只推进档位那枚序号——推进整份的话，更早发出、更晚返回的重连快照会把队列和压缩状态一并当成过期而跳过。回填同样要取读取坐标并只接受「比已采纳的档位读取更新」的响应（本页的重连补读或别的标签页已经显示过更新的档位时，这份更早的取样不许把它写回去）。它**只**推进档位那枚序号、**不**推进用户选择的版本——回填是对服务端值的回读，推进版本会让之后发出的读取（别的标签页改档后本页的重连补读）一并失效；发起与提交前都要确认页面仍挂载、会话 id 未变，期间用户又改档就放弃；输入栏在 `/context` 提交后就能操作，用户切到 `low` 之后那份已经到手但还没解析的 `high` 响应不许写回选择器；上下文的档位只作回退（`runtimeThinkingLevelSessionRef` 记下已经读到运行态档位的会话），否则另一个标签页调档后，取样更早、返回更晚的 `/context` 会把选择器写回旧档位——两者缺一都会让选择器显示服务端并未使用的档位。加载错误页的「重新加载」按钮无条件渲染（`externalWriteBlocked` 只决定文案）：错误会从外部写入变成普通 500，那时两个标记都为假，按标记渲染会让页面失去唯一的页内重试入口。重试成功、以及「移回」成功后的自动重载都必须复用 `restoreRuntimeFromLoad()`（首次加载同一份）：命令在跑时 SSE 建连并不会把界面标记为运行中，只有加载返回的 `agentState.busy` 能说清，丢弃它就会让还在执行的 `/review` 显示成空闲、输入栏没有 Stop 和排队入口。错误页的「移回」入口读 `blockedRecall`，而队列显示只有 `updateQueuedMessages()` 一个写入口：界面状态、`queuedMessagesRef` 镜像和 `blockedRecall` 三处一起更新。因此**任何**一次被采纳的队列更新都会刷新入口——`/context` 先返回 500、带待取回消息的 `/state` 预读或建连补读随后才回来时，页面同样能拿到入口；走到这里的写入自带读取序号与队列代次校验，取到的也比这次加载的预读新（补读可能在预读之后拿到另一标签页刚提交的消息）。外部写入时错误页那次 `/state` 探查同样要取读取坐标并通过校验后再写这个入口：只写 `blockedRecall` 的话，之后返回的旧预读仍能通过「比已采纳的快照更新」的校验，把刚显示的入口清掉。错误页的取回文案按 `externalWriteBlocked` 区分：普通 500 也可能剩下可取回的消息，不能一律说「另一个程序写入了这个会话文件」。已卸载的实例只写存储、不再改界面也不再发起重读（`mountedRef`，setup 里要恢复 `true`：Strict Mode 会多跑一次 setup/cleanup）——否则新输入框看不到这份正文，下一次编辑还会用本地内容覆盖同一个键；错误页只在 `externalWriteBlocked` 或 `recalledPending` 为真时给应用内重试按钮，别的错误（断网、500）在切回时挡在这里同样需要它，而刷新会丢掉内存里的草稿；恢复期间错误页把服务端那句「等写入完成后刷新」换成应用内提示（`chat.externalWriteBlockedTitle`），否则两句话互相打架，而刷新正好丢掉刚取回的消息。重读用 `{ validateView: true }`：带缓存的首屏会直接提交旧内容并清掉恢复状态，之后的后台复验只记日志。会 `destroyRpcSessionsForCwd()` 的信任项目同样要先查这个队列（`hasRecallOnlyRpcMessagesForCwd()`，写在 `trustProject()` 之前），否则写信任的同时就把内存里的消息销毁了。另外这个检查只挡重建路径：能原地应用的 `set_tools`（非空档位之间的切换）复用同一个实例、队列原样保留，不该被拦，而且判断要放在写工具选择之前，别留下一条应用不了的选择记录；客户端也要等服务端确认之后才更新当前会话的档位与勾选，否则被拒绝时界面显示新档、模型还在用旧工具。切换在途时（`toolSelectionPending`）还要禁用**四个**实际入口（桌面 `InputControls`、移动端 `MobileComposerMenu`、`ComposerTopUtilities` 顶部控件，以及 `ChatInput` 传给它们的调用点），并让重入检查排在浏览器偏好写入之前：候选名单仍是旧的，连点两次会拿同一份名单各算一次，后到的请求把先前取消的工具又打开；偏好写早了，当前会话忽略这次点击、新建会话却会采用这份旧名单。命令跑着时的 Stop（`blockedByCommands` 分支）也要做同样的事：pi 不给扩展命令中止信号，命令照跑，但 `stopEpoch` 同样加一、`cancelInFlight()` 同样执行、`mcpPromptWait` 也要中止——否则等 MCP 连接的那条已经过了代次检查，只能靠中止等待退回，等锁的那条则在命令结束后被正常接收。没有守闸的会话（Chat only、子代理——那里没有异步 `input` 钩子）保留兜底：`preflightResult("started")` 发现 epoch 变了就 `inner.abort()` 停掉这一轮，消息已写进记录，所以按已发出处理。
- 等待条件按队列项判一次，位置在 `deliverParkedPrompt()` 拿到提交锁之后、「这一项还在不在队列里」之后：普通消息要等命令返回，命令自己（`/review cancel`）一律放行——否则回合结束后它会被还在跑的命令永远挡住。不能把这个判断放回 `flushParkedWhenIdle()`：压缩结束的 `flushParkedPrompts()` 不经过那里，会借它把消息越过命令直接发出去。派发前的最后一步还要 `diskFreshness()` 复核会话文件：消息可能在命令后等了几分钟，别的进程（pi TUI）追加过记录时沿内存旧分支写会把消息接到过期会话。冲突或读不出来（权限、I/O）时都不派发、不 settle，留在队列里并广播 `prompt_error`，用户可「移回」；提交锁由 `finally` 归还，因为这个函数是 `void` 调用的，异常逃出去就等于把 `promptAdmissionTail` 永久挂住。
- 扩展命令的 `prompt` POST 在派发时就应答，不等 handler 结束：pi 要等 handler 返回才回调 `preflightResult`，`/review` 这类命令能跑几分钟，等待会占住 `preflight` 和 prompt admission，后续提交的提示本来就要等命令结束。`isExtensionCommandPrompt()` 按 pi 的规则解析命令名（`promptCommandName`，与 `/mcp` 归属判定同一实现）。
- 按「后续」发送的扩展命令由 wrapper 自己排队：pi 的命令永远立刻执行（连运行中也是），而「后续」的意思是"这一轮之后"。命令因此停在 `parkedDuringCompaction`（与压缩期间被拒的提示同一个列表），成为普通排队行；本轮结束（`agent_settled` → `flushParkedWhenIdle()`）后由 `deliverParkedPrompt` 派发，Stop 与移回都能把它退回输入框。按「引导」发送的仍然立刻执行，不受影响。`get_state.runningCommands` 暴露正在运行、还没返回的命令（提交原文），前端据此把瀑布流底部那句泛化的「正在运行命令」换成「正在执行 /review …」并加一行「可用 /review cancel 取消」（`lib/chat-phase-label.ts` 的 `extensionPhaseLabel`/`phaseHint`）。
- pi 不给扩展命令任何中止信号（`ctx.signal` 只在模型回合里有值，`agent.abort()` 到不了 handler，扩展事件里也没有 abort），所以 Stop 停不了一个正在跑的 `/review`。只有命令在跑（没有回合、压缩、`!` 命令，也没有等用户输入的扩展弹窗）时，`abort` 直接返回 `{ blockedByCommands }`，客户端据此提示「Stop 无法中断，用 /review cancel 取消」，既不装作停掉，也不关掉还在等用户的弹窗、不压制完成通知。同一个返回值里还要带上 `recallParkedPrompts()` 撤回的排队消息（`steering` / `followUp`）：说了「停」之后它们不该再在命令结束时发出去，前端在提示之后照常把草稿放回输入框。内部中止（`abortForUiFailure` 的 `keepQueue: true`）拿不到返回值，常规中止分支和命令阻断分支都不能撤回暂存消息，否则它们会连同附件一起丢失。
- Stop 的强制关闭只管它停掉的东西：`releaseForcedShutdownOnceStopped()` 用 `pendingPrompts.size` 减去暂存项占用的令牌（`parkedPromptTokens`，停放时登记、出队派发时撤销、结算时把条目上的 `token` 置空，重新入队只在仍占着令牌时恢复登记）与正在跑的扩展命令判断。不减的话，一条排在长命令后面的消息会一直扣着强制关闭，命令到期仍未返回时会话被直接销毁，只存在内存里的消息和附件随之丢失；按实际令牌归属减、而不是按队列行数减，才能让一条派发失败后重新入队的旧行（已结算、只剩队列）不再抵消一条卡在预检的提交。被停掉的回合、压缩、`!` 命令照旧算数，卡住的操作仍有到期回收。

### Compaction SSE events
Newer pi emits `compaction_start` / `compaction_end`; older versions emitted `auto_compaction_start` / `auto_compaction_end`. `handleAgentEvent` accepts both sets to keep `isCompacting` in sync. Manual compact is a blocking POST — the button stays disabled until the response returns.

压缩后必须同时使上下文缓存、进行中的旧预取和页面历史快照失效，再强制读取最新投影；旧预取的返回值标记为非缓存，普通加载不会为它再次复验，直接复用会让新卡片直到重新打开会话才出现。手动压缩的 POST 和 `compaction_end(reason: "manual")` 都按最新投影卡片的 entryId 请求定位，复用 ChatWindow 的阅读锚点恢复，先挂载虚拟窗口再滚动；新定位必须在活动 leaf 变化的清理之后登记。自动压缩只刷新上下文，不强制移动阅读位置。

`buildSessionContext` 不沿用 SDK「压缩摘要排在最前」的投影顺序，而是按原始分支顺序重排，卡片因此回到它真实的时间线位置：其后没有新消息时就是末尾，也就是用户点「压缩」的地方。定位入口取最后一张可见卡片；滚动目标超出可滚动范围时会被夹到底部，卡片就出现在原位置而不是几屏之外，更早的摘要也抢不到定位。不要把投影顺序改回「摘要在前」，也不要按时间戳猜卡片。

### Running state polling + reconciliation
- `AppShell` owns the `/api/agent/running` poll every 2.5 seconds while the tab is visible and pauses it in background tabs. This poll is the only running-session state source; `/api/sessions` must not write a second running snapshot into it.
- `useAgentSession` treats per-session SSE as primary for chat events and opens it before each prompt. `prompt_done` completes the current UI stage and notification immediately, but the idle SSE stays open for a 30-second grace window and is reused by the next prompt. `agent_start` cancels that close timer; `agent_settled` finishes extension-injected runs that have no wrapper-level `prompt_done` and starts a fresh grace window. Do not close on the first `agent_end`: retries, compaction, and extension-queued messages can continue the same logical prompt.
- While a run is active, `useAgentSession` periodically calls `GET /api/agent/[id]` and also reconciles on `visibilitychange`/`online`. This fixes missed terminal events from background tabs or half-open connections.
- 回到前台另有一条补读（`resumeForegroundSession()`，`visibilitychange` → visible、`pageshow.persisted`、可见时的 `online`）：页面冻结期间新增的消息只能靠它看到（被冻结打断的收尾重载、定时任务/后台命令唤醒、另一个窗口），切走再切回来才刷新就说明这里漏了。客户端空闲时先读一次 `/api/sessions/[id]/state`：busy 就 `restoreRuntimeFromLoad()` 重新接管这一轮（否则这一轮结束也不会刷新）；**认为自己在运行时同样要补**——事件流只重放当前流式回复和待交互状态，断线期间完成的轮次不会重放，所以走 `idleMessageReadsRef(sid, { whileRunning: true })` 读一整页。锚点还在尾页就只追加（保留已翻出的历史窗口），接不上才整页重读；整页重读（含首屏自动补页的合并提交）带 `guardLiveMessages`，读取期间已有实时消息落到界面时放弃提交（`loadSession` 返回 `stale`）并重读一次，绝不拿旧快照覆盖刚到的消息。补读提交后会记下这次真正带进窗口的那些记录（`resyncedMessagesRef`；只记读取前窗口末端之后新增的，不记整个窗口；与已有记录**合并**而不是替换，仍在窗口里、尚未被消费的记录要留着，否则连续两次补读会换掉上一次的记录、让迟到的事件重复追加），这批记录只在真正开始一轮新的本地运行时清（`enterMainRun` 里 `!agentRunningRef.current` 的分支），运行中迟到的 `agent_start`（自动重试、断线后缓冲的事件）属于同一轮，清掉会让补读带进界面的消息再追加一遍；**页面冻结期间已发出、恢复后才送达的 `message_end`** 按 `sameResyncedMessage()`（角色；工具结果比 `toolCallId`，其余比 `timestamp`）认出来只收尾流式气泡和工具卡片、不再追加一遍；命中的记录用完即弃。提交时还要 `settleResyncedStreaming()`：窗口里已经有同一条回复的完整版时，冻结前那半截流式气泡必须收尾——断线重连只重放当前流式快照、不重放已完成消息的 `message_end`，工具等待期间也没有新快照替换它。**自定义消息例外：它一律从持久化历史补齐**（空闲与运行中同一条路，事件只用来触发补读）——它的 `timestamp` 在事件里是创建时间、在文件里是落盘时间（排队投递时差很远），两条路没有共同身份，实时追加会让补读带进来的那条在事件重放时再显示一遍。**乐观气泡（`optimisticUserMessageKeyRef` 记内容、`optimisticUserMessageRef` 记气泡本体）不阻止补读**：提交响应没回来只说明响应没回来，服务端可能早已落库并往下跑（弱网下响应延迟/丢失很常见），跳过一次就再没有入口。所以补读照常提交，提交后由 `restoreOptimisticBubble()` 用**位置**判定（不比对内容：带图输入在历史里换成 URL、`/skill:` 与提示模板被服务端展开，正文本来就对不上）：窗口锚点之后已有用户消息（分支摘要那种 `synthetic` 不算）就是已落库，收掉标记；没有就把它接回窗口末尾（整页替换只认可持久化历史，这条当下只有界面这一份），并把 `optimisticUserMessageRef` 写回去——整页提交会清掉它，不写回去第二次补读就拿不到气泡，界面会提前丢掉这条消息。锚点被整页翻过时往前回查 `OPTIMISTIC_PROMPT_LOOKBACK_PAGES` 页，仍判断不出按已落库处理。回查是网络请求，返回后必须复核还是这一次发送（`optimisticSendTokenRef` 每次 `handleSend` 递增，再加 `optimisticUserMessageKeyRef` 与捕获值相等）：期间这条消息可能已经送达、标记已被收掉并追加了正式消息，照着旧结论把气泡再插一遍就是同一条输入出现两次；正文键只由文字和图片算出，同一段文字再发一次键相等，光比它会把旧回查认成新的一次发送。两处提交都要 **`await`** 这个恢复（不能 `void`）：读取队列与刷新的 Promise 必须覆盖回查，否则下一次补读会在气泡还没接回时就开跑，它捕获的 `pendingBubble` 是空的，整页提交把气泡盖掉后再也接不回来。气泡与发送代号必须**在同一次读取开始时一起捕获**（`pendingSendToken`），代号要一路带到恢复结束：整页重读和它的重试可能跨过一次新的发送（A 发送失败后用户改发 B），那样读到的是 A 的气泡、界面上的却是 B 的。`loadSession` 的 `guardSendToken` 在提交阶段复核代号，变了就当作 `stale` 放弃这次提交（整页替换会连 B 的气泡一起盖掉）；重试前也先比一次，省掉注定被拒的整页请求。没有锚点（界面还没有任何 entryId）时只有「这页已到分支起点」才算扫描完整——空会话、只有系统条目的会话都属于这种，没有用户消息就是真的没落库，照样保留气泡，不能按「翻过锚点」把刚发出去的那条抹掉。在途的读取失败（回来时网络还没通）时排队重跑，联网后照样补上；重入的那次等这一轮（含它排队的那一轮）走完才返回，顶栏刷新的转圈等的是这个结论，不是「排队成功」。
- Prompt runs use a monotonic run id; late SSE or slow reconciliation responses from an old run must be ignored so they cannot resurrect stale streaming bubbles.
- 扩展 UI 快照先检查读取顺序，再按键合并：读取坐标记录事件计数，setStatus / setWidget（含删除）分别按 statusKey / widgetKey 记版本。请求后有事件的键保留实时结果，其余键由快照覆盖，不能因 B 更新而跳过 A 的断线删除。删除键暂留版本；采纳有效快照时回收版本不晚于读取计数的记录，仅复制更晚的记录。旧读取受序号检查保护，React 更新函数持有固定副本，后续回收不能影响已排队的更新。
- Running-session polling preserves the existing `Set` reference when ids are unchanged, so the 2.5-second poll does not rerender the full sidebar tree. Streaming assistant deltas are applied in order through a frame batcher; `message_end`/terminal paths flush first, and session switches reset queued deltas.
- `/api/sessions` scans every session file and is not a running-state transport. Agent refresh requests are coordinated at `AppShell` scope so they survive `ChatWindow` remounts: a new session publishes once when its first user message is persisted, then its settled refresh waits up to five seconds and is replaced by a title refresh when that arrives. Existing-session completion remains gated by `settleRun` inside the current mount; never persist its component-local run id in the AppShell coordinator. Never refresh the full list on every `message_end`, non-terminal `agent_end`, or Git-context success.

### Unfinished tool call auto-recovery
- The SDK's `agent_end` event carries the full message array (`messages`) and a `willRetry` flag. `AgentSessionWrapper` caches those and checks them at `agent_settled` (the true idle boundary).
- If the last assistant message contains a `toolCall` without a matching `toolResult`, the tool execution was interrupted mid-flight; the wrapper sends one `followUp` asking the model to finish that call (`findUnfinishedToolCall` in `lib/rpc-manager.ts`).
- Auto-recovery is skipped when the user aborted (`stopReason=aborted`), the response errored (`stopReason=error`), or the SDK will retry (`willRetry`). Per user prompt it runs at most `MAX_AUTO_CONTINUE_TURNS` (3) times and never twice for the same tool call id (no-progress guard).
- The UI is informed via `auto_continue` / `auto_continue_stopped` SSE events (`useAgentSession` turns them into notices). This is deliberately a native-signal-only guard — it never depends on `todo`/`/goal` extension state, and it does not auto-continue ordinary `stop` responses that the model ended on purpose.

### Session title generation uses an independent file-level agent
- Manual auto-naming creates an `operationId` in `AppShell` before opening SSE, then `lib/session-title-operation-client.ts` sends it to `POST /api/sessions/[id]/auto-name`. The route echoes it on `session_title_updated` / `session_title_error`; the client accepts only the matching session, operation, and complete discriminated-union payload, so concurrent tabs and queued requests cannot consume each other's terminal events. One overall deadline covers SSE connection, POST, response parsing, and terminal-event waiting; expiry aborts fetch and closes SSE. The route delegates generation to `generateTitleForSessionFile(filePath, { overwrite: true })`, whose independent SDK services and transport are safe while the main session is streaming.
- The route only resolves the session, submits work, and broadcasts `session_title_updated` / `session_title_error` over the session SSE stream. `lib/session-title-task-coordinator.ts` owns scheduling by stable session id: ordinary callers share work, and overwrite requests share only when their captured name baseline matches. For HMR, `globalThis` stores only the plain task `Map`; every module load creates a current coordinator with current dependencies over that shared registry, so in-flight work survives without freezing old class methods or runners. Deferred-Promise tests cover deduplication, queue order, path migration, manual-rename cancellation, successor creation, cross-generation runner replacement, identity-guard cleanup, and failure cleanup.
- `generateSessionTitle(source, signal?)` in `lib/session-title.ts` supports cancellation and a 90 s timeout. It builds a bounded plain-text transcript from user turns and brief assistant replies, omitting tool results and large payloads; it sends a standalone request through the source agent transport without mutating its session state.

### File-level title generation (manual + automatic + trash + bulk) does not create RPC sessions
- `generateTitleForSessionFile(filePath, options?)` in `lib/session-file-title.ts` titles any session `.jsonl` (active or trashed) without building an `AgentSessionWrapper`: it creates SDK services + an `AgentSession` directly, runs `generateSessionTitle`, then appends a `session_info` entry. The write goes through `lib/session-info-writer.ts`: when a live wrapper owns that file, the entry is appended through **its** `SessionManager` (SDK updates memory and disk together, so pi-web's own write can never look like an external modification — a file-level `SessionManager` append left the live wrapper one entry behind and made every `/context` of a running session answer 409). Without a live wrapper the fresh `SessionManager` path runs as before, keeping the session-id and name compare-and-set checks, so a PATCH/RPC manual rename made while generation is running wins; a name-baseline mismatch against a live wrapper abandons the write instead of falling back to the file path. By default existing names and sessions without user messages are skipped; `{ overwrite: true }` is reserved for explicit manual regeneration.
- The same rule applies to `PATCH /api/sessions/[id]` (manual rename): it prefers the live wrapper's `SessionManager` and only opens a fresh one when no wrapper owns the file. `AgentSessionWrapper.appendSessionInfoName()` is that write path.
- **Automatic first-round naming**: `AgentSessionWrapper.maybeAutoTitleSession()` (triggered once per wrapper at `agent_settled`, guarded by `autoTitleTriggered`) fires `generateTitleForSessionFile` on the session file. Because that path uses its own services/transport, it is safe to run right after the main run settles; success broadcasts `session_title_generated` over SSE, which `useAgentSession` turns into a sidebar list refresh. Sessions that already have a name are skipped, so existing sessions are untouched.
- 会话行的删除确认条提供“归档”和“删除”：归档即默认的 `DELETE /api/sessions/[id]`（移入回收站），删除带 `?mode=permanent`，直接 unlink 会话及其子代理后代，不进回收站、不生成标题。两种操作都要二次确认（确认条先选归档或删除，再点“确认归档”或“确认删除”）；桌面 Shift+点击只跳过选择，直接进入归档确认；移除项目时批量删除仍走归档。
- Archiving a session (`DELETE /api/sessions/[id]`) fire-and-forgets `queueTrashSessionTitle(trashedName)`; the trash list reads the generated name from a tail scan of the file (`readTrashedSessionName` in `lib/trash.ts`, fallback first user message) so restored sessions keep their title.
- Bulk backfill lives in `lib/bulk-title.ts` (`POST/GET/DELETE /api/titles/bulk`, no UI button — it was requested as a one-off backfill and the button was later removed, but the API remains for curl-triggered runs). It snapshots trash + all active sessions and processes its list sequentially. All callers share the global title-task registry; delete/restore path changes migrate the task target while the stable session id remains the scheduling key.

### Sidebar order and Pin synchronization
- `lib/sidebar-preference-state.ts` 是项目/会话排序与会话 Pin 的共享纯归约器；目录不再提供 Pin 按钮或保存 Pin 状态。服务端与客户端乐观更新必须使用同一归约器。
- `lib/sidebar-preferences.ts` persists versioned state in `~/.pi/agent/pi-web-sidebar-preferences.json`; PATCH actions use `withPrivateFileLock()` plus revision conflict detection. `lib/project-directories.ts` uses the same lock helper for atomic multi-browser membership changes. Clients rebase and retry once after a `409`.
- `hooks/useSidebarNavigation.ts` composes the two client synchronization boundaries: `useSidebarPreferences` owns versioned order/Pin state, while `useProjectDirectories` owns serialized directory membership GET/POST/DELETE and focus refresh. Remote membership removals flow into explicit, idempotent preference-removal actions. Do not expose raw directory setters or reintroduce localStorage order/Pin hooks.
- 折叠也走同一份偏好：`collapsedProjects`（普通项目列表）、`collapsedTopPinnedProjects`（顶部置顶区分组）按 `portablePathIdentity` 键记录，`collapsedTeams` 按团队 id 记录；`set_collapsed_groups` 带显式目标值，`merge_legacy_collapsed` 只补不删，因此多设备共享且冲突重放安全。`lib/sidebar-collapse-cache.ts` 只做浏览器缓存（首帧渲染 + 把旧版只存本地的 `pi-web:collapsed-projects` / `pi-web:collapsed-teams` 一次性补进服务端，标记 `pi-web:collapsed-synced`）。`SessionSidebar`、`PinnedSessionsSection`、`TeamSidebarSection` 的折叠都是受控渲染：组件内落地状态只在未提供受控属性时兜底，不要在侧栏里重新引入 localStorage 折叠写入。

### 侧栏导轨（消息 / 置顶 / 团队 / 项目）
- 侧栏是 56px 导轨 + 单视图面板：导轨从左到右自上而下依次是消息、置顶、团队、项目，一次只显示一个视图，没有「全部」聚合视图；当前视图只存浏览器（`lib/sidebar-rail-view.ts`，`pi-web:sidebar-view`，默认 `projects`）。导轨组件 `components/SidebarRail.tsx` 同时支持垂直（桌面）与横向（移动端抽屉顶部）两种排布，`SessionSidebar` 只负责视图内容。
- 视图内容复用原有组件：`ProjectSection`（项目，含 worktree 与拖拽）、`PinnedSessionsSection`（置顶，改传 `title` 为空时不再画自己的小标题）、`TeamSidebarSection`（团队）、`SidebarMessages`（消息）。搜索（`SessionSearch`）在服务端会话搜索之上覆盖当前视图；文件浏览器是 `.sidebar-explorer-section` 的底部一行（32px 标题行 + 顶部一条分隔线，没有四周卡片边框）：收起时只占这一行，展开时从底部浮出（`position: absolute`，`--explorer-bar-height` 留给底栏），**不改变上面列表的高度和滚动位置**（面板 `padding-bottom` 固定让出底栏，列表在两种状态下一样高）。消息视图不显示它。
- 导轨角标三处互不重叠：红点（未读）右上、黄点（等待输入）右下、蓝圈 spinner（有运行中会话）左上。会话归属只有一份实现（`lib/sidebar-rail-counts.ts` 的 `resolveSessionBucket`）：**置顶（项目内 Pin 与顶部置顶区都算）优先，其次团队，最后项目**——一个会话只归一个分组，置顶会话的未读/等待不会同时点亮它原来的分组。红点的含义按视图不同：消息视图是**未读消息条数**（同一会话的多条未读各算一条，因此 ≥ 各分组会话数之和），置顶/团队/项目是**未读会话数**（同一会话只算一个）；黄点在四个视图都是「等你回答的会话数」。消息视图不显示运行中转圈（事件流不回答「哪些会话在跑」）。双击任一导轨项的红点会在**该项自己的未读会话序列**里依次打开下一个（到底回到第一个，游标按视图分开记，`lib/sidebar-rail-counts.ts` 的 `unreadSessionsForView` / `nextInCycle`）：消息视图看全部未读会话，其余视图只看归到自己的；打开后视图跟到会话真正所在的树，消息视图不主动切过去（它没有会话树，切了只会先闪一下再被定位覆盖）。同一视图的行内状态（`SessionItem`）保持原样，不要用角标替代行内指示。
- 会话行按内容自然撑开（桌面最小 34px、带子代理至少 40px、触屏至少 48px，两行标题约 50px），虚拟列表按实测高度累加位置并生成拖拽布局（`lib/session-row-metrics.ts`）。模型图标保持原有 14px 大小，不加外围边框；标题保持桌面 13px、触屏 14px，短标题一行、最多两行；子代理数量显示为模型图标下方居中的无框机器人图标 + 数字，点击切换展开/折叠，行尾不再画箭头。Pin 保留彩色图钉和右侧 3px 色条，不再改变整行底色；悬停和选中态与普通会话一致。删除确认优先显示警示色。点击图钉或时间选色，不打开会话、不触发左滑。桌面图钉放在时间前，悬停时入口仍可见，行内选色。移动端图钉在时间上方，右侧固定 44px 宽，标记按钮高 44px。选色复用 `SidebarMenu` 底部面板，三列三行，最后的「×」与桌面行内选色一样只取消彩色标记，不影响顶部置顶，原会话行保持挂载。未标记会话只显示时间。完整时间、条数、分支在悬停提示里。选中态是内缩 7px 圆角的 `--session-selected-bg` 块，不再画左侧蓝条。桌面悬停显示「置顶（或标记）+ 删除 + ⋯」三个无框按钮，改名在 ⋯ 菜单里，删除只在行内和右键菜单里；选中行不常驻按钮。移动端左滑按钮带文字，行底必须不透明（深色主题的选中色是半透明，叠在 `var(--bg)` 上），按钮层未滑开时 `visibility: hidden`，否则会透在标题下面。项目头 13px、带折叠箭头与会话数、吸顶（`position: sticky`），− / + 悬停才出现（触屏常驻）。
- 移动端抽屉宽 `min(85vw, 340px)`；顶部横向标签均分宽度、选中只留底部蓝条，回收站和设置收进右侧 ⋯。
- 面板标题行与聊天顶栏同高（`--top-bar-height`），右侧依次是搜索开关、刷新、当前视图操作（项目视图的「添加目录」）。导轨底部是回收站与齿轮：齿轮走 `AppShell` 的 `openSettingsSection()` 打开统一设置面板（常规/模型/技能/子代理/插件/MCP/保管库），原侧栏底部的模型/技能/设置按钮已删除，不要再单独加回侧栏入口。
- 消息是事件记录，不是会话状态的投影（`lib/sidebar-messages.ts` + `hooks/useSidebarMessages.ts`）：id 分别来自 ask 进入时间、未读标记时间（缺失时用首次看到的时间，未读消失后再出现会换新 id）、完成轮次 revision、Leader 通知的 requestId，所以同一会话再次产生消息是新记录，旧的「已读 / 移除」不会屏蔽后来的消息；同一次后台完成只留一条「已完成」记录（`withoutCompletionMirrors()` 盖掉它顺手设置的那条「有新活动」镜像，否则一次完成显示两行、红点也算两次）。消息行点击走会话选择（`applySessionSelection`）：目标就是当前会话时不重开会话，只收起移动端抽屉并把侧栏定位过去，侧栏不再自己拦掉当前会话。已经打开过的会话不必再点一次：它被选中且页面真的被看着（`isPageAttended()`，后台标签页不算）时 `markSessionsRead()` 直接把它的消息标为已读；别的标签页/设备看过也算（服务端回执 `readAt` → `markReceiptsRead()`，容差 `READ_RECEIPT_SLACK_MS` 宁可多清，所以消息时间必须用服务端时钟——ask/notify 用 `getServerNow()`、unread/done 用 `getUnreadMarkTime()`，否则本页的 `Date.now()` 会让回执永远比不上；等待回答的会话也算「看过」，`useSessionReadReceipt` 的运行中早退对它放行，否则黄点消息跨设备清不掉）；会话归档或删除后消息只留标题快照，行灰掉、不渲染成按钮。记录在到达时保存快照（含会话名与项目名，会话归档后仍可读），未读全部保留（上限 200），已读按事件时间保留最近 30 条，存浏览器 localStorage `pi-web:sidebar-messages`（格式带 version，首帧空列表 + effect 读取，避免 hydration 不一致；写回跳过首帧，避免用空数组覆盖已存记录）。
- 导轨红点与消息列表共用同一份 state：`markAllRead` / `clearAll` / 单条移除都会同步角标；黄点（等你回答）仍按当前 `awaitingInputSessionIds` 独立统计，不受清空影响。团队消息按约定筛选——只有 Leader 的未读/完成、以及任何成员的 ask 进入消息，普通成员后台跑完不计入红点或列表；Leader 的 `team_notify_user` 经 `publishUserNotificationEvent`（attention 总线的 `notify`）进入列表，不等那轮运行结束。
- 通知定位（`locateSessionRequest`）按目标会话归属先切导轨视图（团队 / 置顶 / 项目）再展开与滚动；视图互斥挂载，不切视图时目标会话树根本没有渲染。
- 项目、置顶、团队的面板标题右侧操作组首位是「多选」，紧挨「定位到当前会话」左侧，批量归档和永久删除在下一行二次确认。子代理可以单选，勾选父项会包含全部子代理。团队操作带勾选时的成员会话 ID，成员移出、Leader 换新会话。切视图清空选择。「定位到当前会话」先切到目标所属视图、展开项目，再用本地定位请求（`manualLocate`，revision 取 `Date.now()`，比通知请求的递增 revision 大但只做相等比较）交给树组件滚动；团队视图的成员列表不参与树定位，挂载后用 `[data-session-id]` 直接滚到那一行（`SessionItem` 的行因此带 `data-session-id`）。通知带来的新请求到达时清掉本地请求，避免挡住它。
- 侧栏配色对齐 PC 参考稿（`pi_web_pc.html`）：`.sidebar-container` 上按 `[data-theme="light"]` / `[data-theme="dark"]` 覆盖一套局部变量，浅色导轨 `#f5f6f8`、面板 `#ffffff`、边框 `#e5e7eb`、菜单选中白卡 + 蓝字（`--accent: #2563eb`）；深色导轨 `#16161a`、面板 `#111113`、边框 `#27272a`、选中项 `#27272a` 卡（`--accent: #60a5fa`）。聊天区继续用原主题，覆盖只作用在侧栏容器内。其他主题（mist/rose/sand/lilac/zenburn/slate/contrast-*/ember/dusk）没有单独配色，回退到主题派生值（`:root` 的 `--rail-bg: var(--bg-panel)`、`--rail-active-bg: var(--bg)`、`--session-selected-bg: var(--bg-selected)`、`--session-selected-text: var(--accent)`）；这组侧栏变量不能写进 `:root, [data-theme="light"]` 或 `html.dark` 主题块——前者含 `:root` 会污染所有主题，后者的 `html.dark` 命中所有深色主题，会把 zenburn / contrast-dark 统一刷成参考稿深灰。选中会话用 `--session-selected-bg`（`#eff6ff` / `rgba(37,99,235,0.16)`）与 `--session-selected-text`（`#1d4ed8` / `#60a5fa`），标题加粗 600，会话行仅在有 Pin 标记时显示对应颜色的色条；项目分组头不随选中会话变色（背景透明、文字保持 `--text-muted`）。导轨菜单保留选中后的左侧 3px 蓝条（`::before`），移动端标签页用底部蓝条。不要改全局 `--bg-selected`——代码块按钮、项目选择器共用它。

### Worktrees and project grouping
- `lib/worktree.ts` resolves linked worktree top-levels back to the main repo `projectRoot`; `listAllSessions()` attaches that to each `SessionInfo` so all worktrees for one repo are grouped together in the sidebar.
- Worktree operations are served by `/api/worktrees` and guarded by the same allowed-root rules as `/api/files`.
- New worktrees are created under `<repoRoot>-worktrees/<sanitized-branch>`. Existing branches are reused; otherwise `git worktree add -b` creates the branch.
- Removing a dirty worktree returns `409` with `{ dirty: true }` so the UI can ask before retrying with `force`.
- Sessions whose cwd points at a removed worktree are inferred back into the main project instead of becoming a phantom project row.
- git prints POSIX-style absolute paths even on Windows, so every path read out of git goes through `toNativePath()` (`lib/paths.ts`) before it is compared or returned. Compare paths with `samePath()`, never `===` — raw equality made `isTopLevel` permanently false on Windows and hid the worktree switcher entirely. Branch names are not paths and must keep their forward slashes. Browser code cannot apply Node path rules, so `/api/worktrees` resolves `currentWorktreePath` server-side; the sidebar must use that identity for highlighting and removal fallback.

### HTML preview renders the file as a document
- 文件监听的连接状态与文件版本独立：`meta` 和 `change` 共用 `getFileWatchVersion()` 的文件标识、大小及修改时间版本；`useFileWatch` 重连只核对版本，版本未变时不得递增 `bust` 或重置预览。隐藏/重开面板及页面回到前台应保留 HTML 输入、选择和滚动状态，暂停期间的同大小编辑、替换和删除仍需使旧预览失效。
- `.html`/`.htm` open in Preview by default. The iframe's `src` is the document route `/api/files/raw/<absolute path>` (path segment, not `srcDoc` and not `?type=raw`) so the page's own relative references — sibling stylesheets, scripts, and images — resolve to sibling files. Subresource requests drop the query string, which is why the mode lives in the path.
- That document stays under `sandbox="allow-scripts"` plus a `Content-Security-Policy: sandbox allow-scripts` response header, so page script always runs in an opaque origin and cannot reach Pi Web's session. Preview stays read-only: POST, `fetch`/XHR, and every other route must keep failing for it.
- A sandboxed frame is an opaque origin, so the browser marks its requests `cross-site` and the origin guard in `lib/request-security.ts` rejects them. `isSandboxedPreviewAssetRequest()` is the single, deliberately narrow exception: GET + `Sec-Fetch-Dest` in {style, script, image, font, audio, video} + the `/api/files/raw/` prefix. Do not widen it, and do not add `allow-same-origin` to the preview iframe.
- 开启密码登录时，`lib/html-preview-auth.ts` 在已通过文件授权的 HTML raw 入口签发 24 小时目录凭据，并重定向到 `/api/files/raw/~preview-<credential>/<absolute path>`；路径中的凭据随相对资源 URL 保留，解决不透明沙盒不发送 `SameSite=Lax` 登录 Cookie 的问题。proxy 只接受带有效目录凭据的既有静态子资源请求，raw 分支共用凭据校验并保留原文件授权；凭据同时受真实路径限制，不能用于登录、fetch/XHR、写请求或目录外符号链接。不得通过关闭登录、放宽 Cookie 或增加 `allow-same-origin` 绕过。
- `getInlineFileMime()` in `lib/file-types.ts` picks the Content-Type for inline file responses; a stylesheet or script served with the wrong type is refused by the browser. `RAW_FILE_PATH_SEGMENT` in `lib/request-security.ts` is the shared name of that route prefix.
### File access allow-list
- `/api/files` is intentionally not a general filesystem browser. Allowed roots come from session cwds, their resolved project roots, `~/pi-cwd-*`, and roots explicitly added with `allowFileRoot()`.
- `/api/cwd/validate`, `/api/default-cwd`, and `/api/worktrees` call `allowFileRoot()` when they make a new location browsable.
- Allowed roots are stored slash-normalized, but that is a Set-key convention, not a correctness requirement: `isPathWithinRoots()` (`lib/path-security.ts`, the single implementation behind `isFilePathAllowed()`) re-resolves and case-folds both sides, so either path form authorizes correctly. Keep that one implementation — it is the security boundary.
- 正文中的本地媒体 URL 由 `MarkdownBody` 携带当前 `sessionId`，项目目录外的文件（如 `/tmp` 截图）由文件 API 核验会话历史中的精确引用。`ChatWindow → StreamingReply → MessageView → TextBlock` 的流式路径和历史消息路径都必须传递该 ID；不能通过放开整个临时目录绕过授权。

### 上游合并取舍（v0.13–v0.15）
- 隐藏页释放 SSE（#1328）未移植：fork 的 SSE broker 已解决连接数问题。但上游让 SSE 不再保活（#1445），页面续租是会话存活的唯一来源，`useAgentSession` 必须继续每 30 秒 POST `/lease`。调试面板的 SSE 一栏因此显示“尚无连接”，属预期。
- 压缩期间排队（#1426）接在 fork 的 `PendingPromptTracker` 和带附件的 `QueuedMessages` 上；`POST /api/agent/[id]` 要把 `queued` 带回 `AgentSubmitAcknowledgement`，否则乐观气泡和队列行会重复。
- 改名保留 `writeSessionInfoThroughLiveSession` 的 stale 语义，`renameRpcSession` 只负责等待启动或关闭中的 wrapper；`appendSessionInfoName` 走 `setSessionName` 以通知扩展。
- 侧聊：`POST /api/sessions/[id]/fork` 只接受 `{ side: true }`，复制走 fork 的分阶段发布；`buildSessionTree` 过滤 `relation.kind === "side"`，侧聊不占侧栏行；普通子代理仍用 `SubagentViewer`，只有侧聊用 `SessionChatPanel`。
- pi 1.5.0–1.5.2 的 `extensions/loader` 只把 cwd 比较换成 `pathsEqual`，`lib/pi-sdk-extension-cache-patch.mjs` 用 `alternativeFrom` 同时接受两种写法。
- `npm test` 走 `scripts/run-tests.mjs`：单文件 3 分钟、单用例 90 秒、整轮 30 分钟，默认并发 2。Node 的 `assert.match` 在大字符串上失败时生成 diff 可能卡死 CPU，所以源码正则测试失败常表现为超时，`pkill` 杀不掉时要 `kill -9`。

### 上游 v0.16–v0.17 的合并

- 侧栏沿用项目排序、会话 Pin、回收站和虚拟列表。共用会话选择入口负责请求滚动定位。侧聊搜索只扫描分叉边界后的正文，点结果会打开父会话和右侧聊天。Agents 条在主聊天切到家族成员时出现，也可在浏览器锁定显示。
- 已读记录按会话写入 `pi-web-session-read-receipts.json`，沿用私有文件锁。`POST /api/sessions/[id]/read` 以服务端时间记账，现有运行轮询分发记录。只有可见、聚焦且有近期操作的页面上报。当前会话由运行转入空闲时按结束轮次上报，等到页面重新满足关注条件再补报。本地未读标记仍保留在浏览器。
- 新会话继续先交付 runtime id 再处理扩展初始化。扩展加载错误可重放，延迟切模仍走可重试的单一任务。`!` 命令边执行边发送输出，先询问 `user_bash` 扩展，运行中的队列及附件继续由 fork 的队列协议处理。Stop 先移回尚未进入执行批次的队列，再等待 SDK 结束，避免停止时模型消费后续消息。
- 扩展唤醒可另起一轮，聊天和索引分页共用 `getTurnAnchors` 规则。索引格式 5 只存轮次判断所需的角色、停止原因和自定义消息类型（外加用量这类元数据），不复制正文。
- 手动压缩完成后保留输入框，通过新压缩卡片的 entryId 定位。历史缓存已收到 304 确认时直接使用该版本；侧聊搜索先查活动分支，找不到命中时走普通分支导航；目标历史窗口挂载后再滚到命中的正文块。
### Secret vault (pi-secret-vault extension)
- 存储和遮蔽在扩展里，pi-web 只有界面：`lib/secret-vault.ts` 按扩展 `src/store.ts` 的磁盘约定（AES-256-GCM、record 绑定名字的 AAD、mkdir 锁、钥匙串条目）读写 `<agentDir>/pi-secret-vault/vault.json`，运行中的会话靠文件签名在下一个钩子同步。`/api/secret-vault` 仅返回元数据，按 `addedAt` 倒序、同时间按名称排序；用户点击“查看”时，`POST /api/secret-vault/reveal` 复用 proxy 登录态和同源校验，通过 `revealSecret` 解密单条原文，响应始终 `no-store`，不重复输入密码。前端一次只显示一条并支持复制，隐藏、成功修改记录或卸载面板时清除原文，不持久化到浏览器存储。`renameSecret` 仍因名字绑定密文而重新加密。改格式要两边一起改并升 `version`。
- `remark` 是记录上的可选明文字段（单行、最多 200 字，写场景、URL 和所需用户名），会经 `sec_list` 发给模型。旧读取方能忽略它，所以没有升 `version`；替换值和改名都必须保留它。人可以在设置页改，模型通过 `sec_remark` / `sec_request` 改，后者每次都会通知用户。两边都拒绝疑似凭证，只有扩展会比对已存的值；`sec_remark` 和 `sec_request` 的参数不展开 `{{sec:NAME}}`，否则真实值会写进明文 remark。
- 扩展用 `ctx.ui.input` 的 placeholder 前缀 `\u0000` 标记密钥输入，`ChatWindow` 的 `ExtensionDialog` 据此渲染密码框并去掉前缀。

### Plugins and skills
- `/api/plugins` uses pi's `SettingsManager` + `DefaultPackageManager` for global/project package install, remove, update, enable, and disable. Disabling writes empty `extensions/skills/prompts/themes` arrays for that package entry.
- `/api/skills` uses `DefaultResourceLoader` so settings paths, package skills, and project `.agents/skills` are listed the same way the runtime sees them.
- Skill toggling edits only the `disable-model-invocation` frontmatter key on the target `SKILL.md`; keep that surgical so user formatting survives.
- `/api/skills/install` shells through `npx skills add ... --agent pi`; project installs run with the selected cwd.

### Dev servers (launch.json + host-owned processes)
- `lib/dev-server-manager.ts` owns every dev server process in `globalThis.__piWebDevServers`, keyed by project cwd — not by an AgentSession, so a server outlives the session that started it (idle disposal, reload) and the panel and later sessions see the same list. Processes are spawned as their own process group and stopped by signalling the group; `npm run dev` otherwise leaves its child holding the port.
- Servers are declared in `.pi/launch.json`, then `.claude/launch.json` (Claude Code's format, so one file serves both; `.pi` wins on a name clash). `lib/dev-server-config.ts` validates entries; a command entry needs a `port`, an entry with only `url` attaches to an outside server and is never killed.
- `lib/dev-server-extension.ts` is a hidden inline extension registering `server_start` / `server_list` / `server_logs` / `server_stop`. The model learns the launch file from the tool description and `promptGuidelines` — no system-prompt edits. Start/stop re-check at call time that bash (or powershell) is active and the switch is on, so they add no capability beyond the shell tool.
- The Settings › General switch is stored in `~/.pi/agent/pi-web-dev-servers.json`, defaults on, and fails closed on a damaged file. Off registers no tools (applies on reload) and does not stop running servers; the bottom-bar entry stays while the project has servers.
- UI: `DevServersShelf` sits in `ExtensionStatusBar`'s `leading` slot, so it appears only in an open conversation, never on the new-session welcome page. Servers and tasks are two separate triggers, each opening its own panel (only one panel is open at a time, both anchored at the composer's left edge). The server entry renders when the project has a server this pi-web process started (running or finished) or its launch file has errors (the trigger then carries a red dot); it shows an icon+count badge for the servers still running; stopped and exited ones fold into the panel's `已结束（N）`, while a server that failed to start stays in the body. A launch file that is valid but never ran does not show the entry (declared servers are listed inside once it is shown). A bar with only that slot hides itself via `:has()` when the shelf renders nothing. Previews are `server:<id>` overlay tabs (`components/overlay-tabs.ts`) sharing the subagent tab slot; `DevServerViewer` frames the URL (host swapped to the page's host for LAN access, `allow-same-origin` dropped if it would share Pi Web's origin) or shows logs.

### Scheduled tasks (wake a session later)
- `lib/scheduled-task-extension.ts` 是隐藏内联扩展 `pi-web-scheduled-tasks`，与 dev server 扩展并列注册 `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete`。任务绑定创建它的会话 id（`ctx.sessionManager.getSessionId()`），工具只能读改本会话的任务；一次性任务用 `delay_seconds`（至少 60 秒）或 `at`，循环任务用 5 段 cron（服务器本地时区，`lib/cron-schedule.ts` 自实现，不引依赖）。
- 存储在 `<agentDir>/pi-web-scheduled-tasks.json`（`lib/scheduled-tasks.ts`），每次修改都在 `withPrivateFileLock()` 下读改写；文件损坏时另存 `.corrupt-*` 并从空开始。触发前先“认领”：写入 lastRun 并把 cron 推到下一次（一次性任务结束），再投递，投递中崩溃不会循环重发；停机错过的多次触发合并为一次。恢复暂停的 cron 任务从当前时间算下一次，不补触发。
- 调度器在 pi-web 进程里，不在会话里（`lib/scheduled-task-scheduler.ts`）：`instrumentation-node.ts` 启动时拉起，API 路由和扩展也会调用幂等的 `ensureScheduledTaskScheduler()`；`globalThis` 只保留一个 interval，每次模块加载替换 `tick`，HMR 后跑的是新代码。投递走共用的 `lib/session-wake.ts`（见下节）。会话不存在时任务记错误并停用；外部改写过的运行中会话不投递。
- 投递方式 `delivery` 默认 `followUp`；只有一次性任务可以选 `steer`，cron 任务一律 followUp（避免反复打断长时间工作），任务改成 cron 时清掉已存的 steer。
- 设置 › 常规 的开关存 `~/.pi/agent/pi-web-scheduled-task-settings.json`，默认开，文件损坏按关闭处理。关闭后调度器立即停止触发（任务保留），工具在会话重载后移除。
- 界面：`DevServersShelf` 有两个独立入口，服务器和任务各占一个触发器、各有自己的面板，同一时间只展开一个。任务入口只列绑定到**当前会话**的任务，其他会话的记录既不渲染也不占入口；入口文字把定时任务与后台命令合并成一个「任务」（`tasks.triggerShort`），两类各带一个图标+数量，只剩一类就只出现那一个；服务器入口另带自己的图标+运行中数量，已停止或正常退出的服务器（启动失败的留在正文）和已结束的任务（一次性任务已触发即 `nextRunAt === null`，命令不在 running/stopping）一样收进各自面板底部默认收起的「已结束（N）」，正文只留进行中的；任务显示创建时间，入口计数与告警只按当前会话筛选，可立即运行、暂停/恢复、删除；定时任务的徽标数和读屏文案都用 `pendingTaskCount`（启用且有待触发时间），暂停的任务留在列表里但不计入；删除/移除要等列表刷新确认记录已消失才收起面板，动作失败的错误单独记录（`actionError`），不会被轮询刷新清掉；两个入口分别在项目有服务器、当前会话有任务时出现。`pi-web:scheduled-task` 消息是回合锚点（`isMessageGroupAnchor`），与子代理回报一样开启新一轮显示。
- `rpiv-todos` 在同一状态栏的左侧打开，和定时任务共用弹窗定位。待办取运行时 widget 或当前会话的历史快照，其他扩展 widget 沿用右侧弹窗。

### 重启恢复（被中断的对话）
`lib/restart-recovery.ts`：进程一死 wrapper 和运行状态全没了，所以 `agent_start` 时把「哪个会话的一轮还没跑完」写进 `<agentDir>/pi-web-interrupted-runs.json`（每个会话一条，`agent_settled` 删除；子代理会话不登记，父会话的回合才是恢复入口）。`instrumentation-node.ts` 启动时调用 `recoverInterruptedSessionRuns()`：候选在启动时**固定成快照**（`snapshotInterruptedRuns`），投递前先查这个会话是不是已经在跑（在跑就跳过、**不消费**记录），再按**轮次身份**认领（`claimInterruptedRun` 同时比对 `runId` 与 `startedAt`，兼容无 ID 的旧快照）——`markSessionRunStarted` 每次调用都生成新的 `runId`，所以「用户手动打开了某个候选会话并开跑」会让快照里那条旧记录认领失败，不会被删掉；中途再退出时没尝试过的记录仍能恢复，已尝试的不重试。实时认领（不比对身份）会把等待期间新登记的记录先删掉、再因为「正在运行」跳过，下次重启就恢复不了它们。然后用 `wakeSession()` 唤醒（投递前经 `beforeDeliver` 再复检一次运行状态：`wakeSession` 打开会话、等扩展初始化和模型就绪的这段异步等待里，用户可能已经自己启动了这个会话，此时再投一条 `triggerTurn` 的 `followUp`，SDK 会把它排进用户正在跑的轮次，等于替旧任务又开一轮；被抢先按 `skipped` 计、不算失败，也不动新轮次的标记；同一处还要比对 `sessionStopCount`——标记在认领时就被删掉了，用户之后按 Stop 只清得到 wrapper 状态，代次一变这次待投递的恢复同样作废），恢复最多同时占用 4 个名额（`MAX_CONCURRENT_RECOVERIES`），初始化等待和后台运行都占名额；任意一个结束后补入下一条，不等待最早启动的长任务。`waitForTurnEnd()` 按秒查 wrapper：settled、停下来等用户回答、wrapper 被关闭都会释放名额；超过 `MAX_TURN_WAIT_MS`（30 分钟）只记录告警，仍运行的会话继续占用名额，避免实际并发突破 4。相邻启动保留全局 1.5 秒间隔，错开四个 worker 的加载启动。单次最多尝试 10 个候选，超过 24 小时的记录直接丢弃；尚未获得名额的候选不提前认领。记录缓存在 `globalThis.__piWebInterruptedRuns`（按文件路径分桶）：wrapper 跨热更新存活，模块级快照会让新旧实例互相覆盖记录。
- 唤醒消息（`pi-web:restart-recovery`，在 `WAKE_MESSAGE_TYPES` 里，信息流中默认折叠）要求模型**先只读核对现状、不要重做已生效的操作**，再从中断处继续：工具调用可能已经执行，只是结果没落进会话，直接「继续」会导致重复写入或重复提交。
- 只恢复正在跑的那一轮；排队未派发的消息正文只在内存里，重启后已经没了，不重发。会话已被用户打开并在运行时跳过该条。永久删除会话时 `forgetSessionRun()` 清掉标记。
- 被 Leader 暂停的团队成员不参与恢复：认领后即跳过（不打开会话，中断的那一轮按已取消处理），投递前再复检一次，覆盖「等待初始化期间被暂停」的情形。读取团队文件失败按未暂停处理，不让坏文件卡住启动恢复。
- 用户按下 Stop（含「只有命令在跑」那个分支）**立刻**清掉标记，不等 `agent_settled`：工具或扩展不响应中止时 `inner.abort()` 会一直等着，只看结算事件的话这期间重启就会把用户已经取消的任务重新唤醒。`stopRequested` 让 Stop 到结算之间的 `agent_start` 不重新登记（抑制在 `agent_settled` 里复位，所以结算时被 flush 出去的排队消息照常登记；abort 的 `finally` 也复位一次兜底）。抑制**只在确实取消了 agent 回合时**才设置（`isStreaming || awaitingAgentSettled`）：手动压缩、`!` 命令这类停止没有 agent 回合，也就不会有迟到的 `agent_start` 要挡，而它又不会产生 `agent_settled`，把抑制留着会让这个会话之后正常提问的轮次一直没有标记。内部中止（`keepQueue: true`）不算用户的 Stop，不清标记。
- 开关在 设置 › 常规（`lib/restart-recovery-settings.ts`，默认开启，文件损坏按关闭处理）；关闭时启动只清空标记不唤醒，避免用户重新打开开关后被旧标记突然唤醒。

### 唤醒会话与后台命令
- `lib/session-wake.ts` 是服务端唤醒会话的唯一入口（定时任务和后台命令共用）：wrapper 已回收就 `startRpcSession()` 重新打开，`waitUntilReady()` 后用 `sendCustomMessage(..., { deliverAs, triggerTurn: true })` 投递带 `display: true` 的自定义消息。`followUp` 等本轮全部做完，`steer` 在当前工具调用后插入；空闲会话两者都直接开新一轮。等回合开始最多 2 秒即视为投递成功，之后的失败走 `onLateError`。`SessionWakeError.permanent` 表示会话已不存在。
- 排队中的唤醒消息只在送达时才写进会话文件，而 `recallAgentMessageQueue()` 只投影 user 消息。所以 Stop 和 `clear_queue` 在清空前用 `readQueuedCustomMessages()` 取出 `WAKE_MESSAGE_TYPES`（`lib/wake-message-types.ts`）的消息，清空后以 `sendCustomMessage(..., { triggerTurn: false })` 追加进会话：写入文件、聊天可见、下次发送时在上下文里，内容末尾注明未投递的原因，`details.keptAfter` 为 `"stop"` 或 `"clear"`，不会开新一轮。运行中清空时 SDK 推迟到本轮结束再追加。
- steer 与会话结束的竞争不需要处理：每轮结束时 agent 循环先检查 steer 再检查 follow-up，末轮之后剩下的消息由 SDK 的运行后续跑消费；空闲会话收到 steer 与 follow-up 都直接开新一轮。只有 Stop 会跳过续跑，由上一条兜底。
- 任务回报在信息流里是一张和工具卡同一套外观的卡片（`lib/task-return.ts`、`components/TaskReturnRow.tsx`）：状态点 + 类型标签 + 名称 + 右侧结果栏，成功绿框、进行中黄框、失败/已停止/已中断红框；定时任务、后台 bash、`session-review-report`（显示为 review）及子代理回报使用具体类型标签，成功不画勾，失败标记放在行尾，结果栏按状态、退出码、耗时、结束时间排列。新后台命令回报在 details 保存事件当时的 label/durationMs/endedAt；旧消息从原正文标题读摘要，时间只能回退到消息时间。只有独立启动且已完成的任务回合才整轮折叠；连续任务回合只留最新一条，更早的汇总成功/失败数，展开时才构造 JSX。运行中、未完成工具/问卷、模型报错/截断/中止不整轮折叠。团队对话、重启恢复、压缩和未知扩展沿用原展示。展示层给独立 review 报告补边界，不改持久化回合计数或大纲锚点；搜索、大纲与阅读位置恢复共用定位 token，展开任务串、目标回复及独立任务行正文；running 的 check-in 保持独立展示，不计入成功/失败汇总；含用户手动 `bashExecution` 或可见非任务自定义消息的组不整轮折叠。常规工具调用折叠为单行，点击看原输入与结果。助手页脚里时间常驻右下角，模型名与其余数字悬停/聚焦显示（触屏常驻）。
- 后台命令：`lib/background-command-extension.ts` 是隐藏内联扩展 `pi-web-background-commands`，注册 `bash_background` / `bash_background_output` / `bash_background_stop`，和 `server_start` 一样要求 bash（或 powershell）处于激活状态。进程由 `lib/background-commands.ts` 持有（`globalThis.__piWebBackgroundCommands`），输出只在内存里（最近 256 KB）；命令列表另存 `<agentDir>/pi-web-background-commands.json`。pi-web 退出时 `exit` 处理器中止所有命令，pi 的 `killProcessTree` 同步杀进程组（SIGKILL 杀掉 pi-web 本身时可能留下孤儿进程）。下次启动 `instrumentation-node.ts` 调 `recoverBackgroundCommands()`：上次仍在运行的命令标为 `interrupted`，以 followUp 唤醒对应会话说明已中断、需要时重跑，状态落盘后不会重复报告。通过 `createProjectCommandBashOperations()` 执行，shell、环境变量、`shellCommandPrefix` 与 bash 工具一致，停止时由 pi 的本地执行器杀进程树。命令含 `{{sec:NAME}}` 引用时，`bash_background` 通过每会话 `pi.events` 与 pi-secret-vault 协作（`pi-secret:background-capability-v1` 无数据能力查询、`pi-secret:background-runtime-v1` 取回本次 runtime）：记录只保存占位符，启动瞬间用 vault 的 `injectBashCommand` 环境变量方式展开，运行中读取/唤醒按需脱敏且不返回未完成行，结束时一次固化安全结果并立即释放快照；旧宿主或缺失 runtime 时明确拒绝，绝不执行字面模板。带引用的 `bash_background` 只在 `tool_call` 时向宿主查询能力并校验引用。
- 退出时唤醒会话并附上退出码和最后 40 行输出；`delivery: "auto"`（默认）失败用 steer、成功用 followUp，也可显式指定。AI 自己 `bash_background_stop` 的命令不唤醒，用户在面板里停止的会以 followUp 告知。`check_in_seconds`（至少 60）在运行期间按间隔以 followUp 唤醒并附最近输出，最多 12 次，之后只在退出时唤醒。同一命令的唤醒串行，`notifyError` 记录最近一次唤醒失败并在面板中显示。
- 内联扩展列表在 `startRpcSession()` 创建 wrapper 时确定。正式环境每个 wrapper 都由当前运行的代码创建，开关在 factory 内检查，所以切换开关后 `reload` 即可生效；只有开发时 HMR 改了扩展列表，已存活的 wrapper 才拿不到新扩展，需新开会话或等回收后重开。
- 列表 API 按项目返回记录（`lib/project-scope.ts` 的 `filterToProject()`）；左下角 `DevServersShelf` 只保留当前会话的记录，其他会话（含同目录、其他 worktree 和子目录）既不渲染也不计入入口。永久删除会话（`DELETE ?mode=permanent`）时删除其定时任务、停止其后台命令且不唤醒；归档可恢复，保留不动。
- `lib/session-wake.integration.test.mjs` 用本地 OpenAI 兼容假服务覆盖“无存活 wrapper 时唤醒重新打开会话并跑一轮”；种子 assistant 消息必须带 `usage`，否则 SDK 读取上一轮用量会报错。
- 设置 › 常规 的开关存 `~/.pi/agent/pi-web-background-command-settings.json`，默认开，损坏按关闭处理；关闭不影响正在运行的命令。左下角 `DevServersShelf` 只列当前会话启动的后台命令（面板结构与行内元素不变：启动时间、输出、停止/移除；因为全是当前会话，行内不再标注归属会话），入口计数只统计当前会话，可展开输出、停止和移除。

### Built-in subagents
- 项目和置顶列表中的嵌套子代理默认折叠，`VirtualizedSessionTree` 只记录手动展开或定位展开的父会话 ID。定位请求展开目标的所有祖先，已处理的同一请求不能覆盖手动折叠。单独置顶的子代理仍作为独立根节点显示。
- 子代理自己的通知静默，工作回报仍照常投递父会话。运行轮询的 `subagentSessionIds` 是子代理本身，和 `subagentsActiveSessionIds`（等待回报的父会话）不能混用。页面合并本次、上次轮询和会话列表里 `relation.kind === "subagent"` 的身份，覆盖完成时实例已经回收的情况。侧栏保留已读记录，不显示未读或等待角标。交互请求仍送到子代理窗口。
- The global `builtInEnabled` switch is persisted in `~/.pi/agent/agents/settings.json` and defaults to `false` when the file or field is absent. Malformed settings fail closed; atomic updates preserve unknown fields.
- The inline built-in extension factory is always present so reloading an existing wrapper can apply setting changes, but it registers no tools while disabled. After changing the switch, the user must explicitly reload the current session.
- When enabled, only a recognized legacy `pi-subagents` extension that registers any reserved tool (`Agent`, `get_subagent_result`, `steer_subagent`, or `stop_subagent`) is removed. Unrelated extensions remain loaded, and resolved conflict diagnostics are discarded.
- Runtime `Agent` dispatch checks the setting again so a stale tool call cannot start a subagent after the feature is switched off.
- See `docs/adr/0003-built-in-subagent-toggle.md` for the precedence and persistence rationale.

### Auth and model config
- `ModelsConfig` combines models from `~/.pi/agent/models.json` with provider auth status from pi's `AuthStorage`/`ModelRegistry`.
- Provider listing is capability-driven, never id-driven: `lib/provider-listing.ts` decides membership from `auth.apiKey.login` / `auth.oauth` plus the stored credential type, so dual-auth providers (anthropic and github-copilot today — which providers declare both changes between SDK releases, so never assume it from an id) appear exactly once and never fall through both lists (#309). `lib/provider-listing-runtime.ts` adapts `ModelRuntime` to those pure helpers.
- auth.json holds **one** credential per provider and `ModelRuntime.logout()` deletes whichever it is. The delete routes therefore use `removeStoredCredentialIfType()` to compare and delete under the same file lock used by pi's auth storage. `ModelsConfig` also refreshes *both* provider lists after any auth change — refreshing one leaves a dual-auth provider rendered twice.
- OAuth/device-code/manual-code flows are streamed by `GET /api/auth/login/[provider]`; manual code responses POST back with a short-lived token stored in `globalThis.__piLoginCallbacks`.
- API-key routes store and remove keys through `AuthStorage`. Status endpoints must never return the raw key.
- The model test route is `app/api/models-config/test/route.ts`; `app/api/models/test/` is not a real route.

### Global attention notifications
- `lib/attention-events.ts` publishes normalized ask/dialog/custom events to the app-level SSE subscription. The upstream `ExtensionUiRequest` protocol does not carry a source tool-call id, so select/input suppression while an ask is active is deliberately a **session-level heuristic**, not exact origin matching. It prevents duplicate ask notifications but may suppress an unrelated concurrent select/input notification in the same session. Do not claim exact matching or patch SDK tool internals; exact matching requires an upstream origin field propagated by the extension and SDK UI protocol.
- `AppShell` owns the running-session snapshot and `useRunningSessionTransitions`; `useBackgroundCompletionNotifications` consumes completed transitions, while `SessionSidebar` only receives the current snapshot/transitions for unread markers and list refreshes. `lib/running-session-transitions.ts` owns the pure diff.
- `hooks/useSessionNotifications.ts` is the composition boundary for browser notifications and the in-app floating queue. `useCompletionNotification` publishes the in-app intent before applying browser permission/enabled gates, then remains responsible for system delivery; `useFloatingSessionNotifications` owns per-session deduplication, manual dismissal, and clearing when the session becomes active. Completion effects set `showWhenActive` so the session being viewed still gets a completion popup; attention events omit it (only `notify`, the Leader's out-of-band report, sets it) and remain background-only. 站内通知左侧那条 3px 色条按 `tone` 走：`attention`（`attentionNeedsReply()` 为真——ask 问卷、扩展 dialog、custom 界面，都卡着一轮运行等用户回答）是黄色 `#f59e0b`，其余（完成、`notify` 汇报）是强调色。`tone` 从 `SessionNotificationOptions` 一路带到 `FloatingSessionNotification`，只作用于站内卡片，系统通知没有这个概念。Keep the queue and rendering out of `AppShell`.

### Completion sound
- `hooks/useAudio.ts` stores the toggle in `localStorage` as `pi-sound-enabled` and reuses one `AudioContext`.
- Browser autoplay policy means sound must be unlocked from a user gesture; `ChatInput` calls the unlock hook from interactive controls, and `ChatWindow` plays the tone from `onAgentEnd`.

### PWA 版本与 Service Worker 更新策略
- 发布版本以已合入的上游稳定版为前缀。从上游 `v0.17.0` 的首次发布起使用 `0.17.0-merge.1`。同一上游稳定版的后续代码变更将 `merge` 序号递增 1，并同步更新 `package.json` 与 `package-lock.json`。
- 生产环境必须使用每次构建唯一的版本标识注册 `/sw.js?v=<build-version>`，静态缓存名称也必须包含同一个版本；不能只使用长期不变的 `package.json` 版本，否则代码变化后浏览器可能继续命中旧 chunk。
- 新 Service Worker 安装完成后保持 `waiting`，由界面提示“发现新版本”；用户确认后发送 `SKIP_WAITING`，并在 `controllerchange` 后刷新页面。不要在 `install` 阶段无条件调用 `skipWaiting()`。
- 激活新 Service Worker 时只清理 `pi-web-` 前缀下的旧版本缓存，不得清理其它站点数据或认证信息。`/sw.js`、页面导航和 API 请求必须绕过静态资源缓存。
- 开发环境不注册 Service Worker，并在 Next 客户端代码加载前注销同源旧注册、删除 `pi-web-` 缓存；清理完成后若页面仍被旧 worker 控制，只自动重载一次，避免刷新循环。
- 重启 8081 的 Node/Next.js 进程不会注销浏览器中的 Service Worker。已有标签页或独立 PWA 窗口可能继续由旧 worker 控制，必须让页面重新加载并执行清理逻辑；必要时关闭该同源的全部页面后重新打开。

### CI 工作流（fork 本地差异）
- `demo-pages.yml` 在本 fork 只由 PR 与手动触发运行，已移除 push 触发：fork 未启用 GitHub Pages，push 触发会让 `actions/configure-pages` 必然失败。合并上游时不要恢复该 push 触发。
- `ci.yml` 与 `release-package.yml` 的 `runs-on` 固定 `ubuntu-24.04`，不要改回 `ubuntu-latest`：后者会随 GitHub 换系统版本，26.04 上 `npx playwright install --with-deps chromium` 找不到 `fonts-unifont`、`xfonts-cyrillic` 等包（apt 返回 100），发版会在装浏览器依赖这一步无故失败，看起来却像代码坏了。等 Playwright 正式支持新版本再主动改。
- 上游 e2e 用例与它对应的产品改动必须成对合并。本 fork 重写了 `MarkdownBody`/`MermaidBlock`/`AppShell`/`run.mjs` 等文件，上一轮合并只带进了上游用例而丢掉了实现，CI 因此变红。三个已知配套点：`CodeHighlight.tsx` 与 `MermaidBlock.tsx` 的代码块背景必须用 `backgroundColor`（不能与 Prism 主题的 `background` 简写混用）；`AppShell` 根部必须挂 `useTheme()`，否则系统配色切换不生效；`extension-dialog.mjs` 的通知断言要按通知架可能同时保留同文案通知来写。
- 同一类合并丢失还发生在提及链路上：`AppShell` 给 `FileViewer` 传的 `onAtMention={handleAtMention}` 是整文件提及（无选区时的 `@` 按钮）的唯一入口，`handleAtMention`/`handleAtMentions`/`handleFileLineMention` 三个回调还需在移动端回到输入框。`e2e/file-panel.mjs` 断言这条链路的输入框取值与面板开关，合并 `AppShell` 后必须保持通过。

### 上游合并取舍（v0.11.0 起）
- 侧栏保留 fork 实现（ProjectSection、sidebar-preferences 同步、回收站、会话搜索）。上游 v0.11.0 的侧栏重设计（`session-ui-state`、分组/归档/项目置顶、行菜单 Fork、新会话项目栏 `NewSessionContextBar`/`ProjectWorktreePicker`）及依赖它的后续功能均未合入，合并时对这些新文件按删除处理，需要时单独移植。
- fork 早期以 squash 方式整合上游，合并基线之前的上游改动可能从未进入 fork，三方合并会把它们当作“fork 已删除”静默丢弃。合并时对基线已有、fork 缺失的上游功能要逐个确认，例如本次补回的 Service Worker 导航/静态资源 8s 首字节超时（上游 #879）。
- 上游与 fork 都实现过的功能，按以下结论合并，后续合并不要重新引入另一套：
  - 会话目录变化：`lib/session-list-scanner.ts` 采用上游 v0.12.2 版本（尾部续读 #1259、成员检查 #1100、延后写索引）。fork 原有的 recursive `fs.watch` 增量 stat 从未被启用（`trustWatcher` 无调用方），已随之移除，`session-reader.ts` 不再导出 `invalidateSessionDirectorySnapshot`。
  - 旧消息分页：fork 的 `loadEarlierMessages` 在同一次 `setHistoryPage` 中提交游标和 `loading`，并拒绝重复 entryId，上游 d474ce2 的重复前插问题不存在，未移植。
  - 新会话首条消息：切走后照常发送，由服务端接管（见“新会话首条消息由服务端接管”），不再移植上游 e7d0fda 的客户端实现。
  - 通知：fork 的 NoticeShelf 收起时单行居中，上游 d850be1 不适用；终端二维码（#755）按 `splitNoticeText` 以 `.notice-shelf-art` 渲染。
  - 回合最终回答的拆分副本通过 `lib/turn-views.ts` 按原消息缓存（#1005），不要在渲染中重新 `withAssistantBlocks`。
  - 流式 markdown（上游 a952ed5 `markdown-blocks`）：保留 fork 的 `streaming-markdown-blocks`。实测 2.1 万字符的回复，只要正文里有一个行内 HTML（如 `<kbd>`），上游切分就整体失效，每帧平均重解析约 1.1 万字符；fork 平均约 220 字符，且未闭合围栏走纯文本快路径。无 HTML 时两者相当。MarkdownBody 额外整体 memo。
  - 流式渲染范围（上游 e8d91ef `StreamingStore`）：已移植外部 store，继续使用 fork 按帧合并的增量；`StreamingReply` 单独订阅正文，ChatWindow 只订阅流式状态和块数，块增删时更新 fork 的运行中过程窗口。ChatInput/ChatMinimap 保持 memo，minimap 测量通过稳定 getter 读取当前回复。message_end 仍先 flush，再追加完成消息并清空 store；会话切换继续 reset 帧队列，旧 run 事件仍在原入口拒绝。`TextBlock` 直接渲染当前 `block.text`，仅按需加载的完整正文进入 state，稳定 key 不得冻结流式文字。
  - Prism 按需加载（上游 046bc67）：聊天代码块保留 fork 按语言拆分的 `lib/prism-languages.ts`；文件查看器仍用完整 Prism，因为服务端识别的语言多于按需加载表。代码块接入上游 `lib/highlight-queue.ts` 的高亮预算：同一任务内超出预算的代码块先纯文本显示，空闲时由新到旧补上高亮。
  - HTML 大文件预览（上游 93b3aba）：fork 的预览走 `/api/files/raw/` 文档路由，不受 256 KB 分块限制，未移植。
  - 删除项目全部会话（上游 c8182b1 `session-delete`、`/api/sessions/delete`）：fork 侧栏已有“移除项目并删除会话”，删除路径保留 fork 的回收站与级联改写登记，未合入。
- 子代理查看采用上游 SubagentViewer：`AppShell` 的 `agentTabs` 与文件、终端标签并列，激活时与终端互斥地覆盖文件标签，关闭时按终端、子代理、文件的顺序选择下一个；切换项目时丢弃子代理标签。MessageView 的回调为 `onOpenSubagent(sessionId, label)`，不再跳转主会话。
- 文件标签按项目暂存（上游 d69b33e）：`useFilePanel.switchWorkspace()` 在 `handleCwdChange` 的项目切换处调用，查看器状态按 `workspaceGeneration` 回写到所属项目；激活中的终端在切换后继续占用面板。
- 侧栏的“等待输入”来自 `/api/agent/running` 的 `awaitingInputSessionIds`（运行中且有阻塞型扩展 UI 请求），`SessionItem` 用琥珀色呼吸圆点替换运行动画，其余仍按运行中处理。
- 会话行在桌面端用 Ctrl/Cmd/Shift/Alt 点击或中键点击时，以 `lib/session-links.ts` 的 `?session=` 链接在新标签页打开；URL 链接的会话已不存在时，侧栏采用的项目保持空白新会话，不恢复其上次打开的会话（#1168）。
- 运行期间 ChatWindow 通过 `useAudio().holdAudio()` 保持提示音的 AudioContext 运行，空闲时自动挂起（#1157）。
- `display: false` 的自定义消息与 pi TUI 一致完全不渲染（ChatWindow 跳过且不计入过程详情，MessageView 入口兜底），不再显示“隐藏的扩展消息”卡片。
- CLI 的 `version/status/stop/open` 来自上游；`pi-web update` 在 fork 中禁用，只打印 fork Release 与 `scripts/macos-service.sh` 的更新方式，绝不执行 `npm install -g @agegr/pi-web`。
- 消息 key（上游 #1184）：`lib/message-keys.ts` 的别名在 `useAgentSession.commitContextSnapshot()` 统一计算，ChatWindow 的消息、过程分组和分组 Fragment 都按 `messageKeys` 取 key，MessageView 的块按位置取 key。fork 读取器与上游有两处差异，测试已按 fork 行为调整：历史用户图片被换成按需加载的 URL，所以用户消息只比较文字和图片类型；压缩摘要按 SDK 上下文投影放在最前，运行中途压缩后本轮消息改用各自的 entry id。
- 延迟 provider 的启动模型切换（#1240）在 fork 中仍在扩展绑定后于后台执行，通过 `trackStartupModelSwitch()` 登记可重试操作。`whenExtensionsBound()` 不带请求期限；单次 finalize/prompt 的等待超时只拒绝请求，后台审批、切模和目录发现继续执行，不得写入 `extensionsError`。真实切模失败才持久保留错误并阻止发送；显式 `finalize-existing` 重试复用同一个 runtime，且并发重试共享一次切换。手动偏好与启动切换在 wrapper 内串行提交：成功手动选模会解除错误并废弃旧启动目标，旧任务不得再覆盖模型或写回错误；失败的手动选择不取消初始化。仅调整强度时仍初始化目标模型，并在切模后恢复用户原始请求的强度，不能继承占位模型的限幅结果。
- 生产 `npm start` / `start:lan` 与 macOS 服务统一通过 `bin/pi-web.js` 启动。`bin/next-server.js` 在 Next 加载前过滤普通请求与升级请求的 `x-prerender-revalidate`，避免发布包的预览标识绕过登录和来源检查。`bin/production-server.js` 同样先加载此过滤器，安装目录可只读。
- 上游 v0.12.2 的回合耗时（#1222）、缓存与费用提示（#1265，设置 › 常规开关）、过程折叠摘要、长思考分段渲染（#1196）、代理切换器的用量和子代理标签开关、技能文档相对链接（`MarkdownBody` 的 `onNavigateLink` 经 ref 读取，保持块级 memo 命中）、终端主题和新主题已移植；上游侧栏相关的文档段落未合入。
