# 性能优化与潜在 Bug 排查方案（2026-12-11）

> 本文档基于当前工作树（`@agegr/pi-web` `0.20.0-merge.26`，提交 `9191a5f6` 之后）的静态代码审计、构建产物分析、`tsc --noEmit` 与 `npm run lint` 实测结果编写。
> 已在 [`docs/plans/2026-12-08-performance-and-resource-audit.md`](./2026-12-08-performance-and-resource-audit.md) 中完成修复或验证良好的条目（如 SDK 冷热条目存储、Brotli 静态传输、离屏行跳过 `useSkipOffscreenRows`、`MessageView` 自定义 `memo` comparator、SSE 背压等）不再重复列出，本文聚焦**尚未覆盖的新问题与进一步优化空间**。

---

## 1. 结论总览

### 1.1 潜在 Bug 与边界风险

| 编号 | 优先级 | 类别 | 问题摘要 | 位置 |
|---|---|---|---|---|
| **BUG-1** | **P1** | 安全/稳定性 | `HTML_PREVIEW_MAX_BYTES` (10MB) 已定义但未生效，超大 HTML 预览会同步全量读入内存并拼接 polyfill | `app/api/files/[...path]/route.ts:445-451`, `lib/file-types.ts:4` |
| **BUG-2** | **P1** | 并发竞态 | `MermaidBlock` 多图并发渲染时重复修改全局 `mermaid.initialize` 单例配置 | `components/MermaidBlock.tsx:58-76` |
| **BUG-3** | **P1** | 事件循环阻塞/缓存雪崩 | `/api/file-index` 非 Git 目录同步 BFS 扫描最多 50,000 文件；缓存满 20 条直接 `clear()` 全清空 | `app/api/file-index/route.ts:72-104, 144` |
| **BUG-4** | **P2** | Hooks 竞态与隐式依赖 | `useAgentSession` 卸载清理直接读取可变 Ref（6 处告警）；3 个轮询 Hook 隐式依赖 `refresh` 绕过 `cwd` 闭包过期 | `hooks/useAgentSession.ts:5581-5597`, `hooks/useBackgroundCommands.ts:52`, `hooks/useDevServers.ts:60`, `hooks/useScheduledTasks.ts:54` |
| **BUG-5** | **P3** | 长运行内存增长 | 会话路径双向缓存 `__piSessionPathCache` / `__piPathToSessionIdCache` 及 `PlantUmlBlock.approvedSources` 无上限淘汰 | `lib/session-reader.ts:518-526`, `components/PlantUmlBlock.tsx:16` |

### 1.2 性能优化空间

| 编号 | 优先级 | 领域 | 问题摘要 | 预期收益 |
|---|---|---|---|---|
| **PERF-1** | **P1** | 客户端流式渲染 | 工具流式输出期间（每 150ms），`activeToolResults` 更新导致 `ChatWindow` 全会话遍历（`messageRenderIndex`、`collectSessionArtifacts`、`countSessionFileMutations`）重复执行 | 消除长会话工具运行期间的主线程周期性 O(N) 计算 |
| **PERF-2** | **P1** | 首屏体积与解析耗时 | 首屏 `page-*.js` 仍达 **1.28 MB raw**，侧栏/弹窗内 8,000+ 行低频组件（`FileExplorer`、`TeamSidebarSection`、`ChatMinimap` 等）仍为静态引入 | 首屏 JS 体积再降 **25%–35%**，缩短冷启动 Parse/Compile |
| **PERF-3** | **P2** | 服务端主线程阻塞 | 文件路由 `statSync`/`readdirSync`、会话导出 `readFileSync`+`rmSync` 等同步 I/O 阻塞事件循环 | 降低大目录浏览、大会话导出对并发 SSE 流的卡顿影响 |
| **PERF-4** | **P2** | React 状态粒度 | `useAgentSession`（5,791 行）将高频跳动状态（`agentPhase`、`activeToolResults`、`toolClocks`）留在顶层 `useState`，触发 `ChatWindow` 整树重渲染 | 流式与工具执行期 `ChatWindow` 渲染次数大幅下降 |
| **PERF-5** | **P3** | 代码卫生与可维护性 | 76 条 ESLint 警告（64 条未用变量/死导入、11 条 Hooks 依赖、1 条 Next 导航告警） | 清理死代码、降低重构回归风险 |

---

## 2. 潜在 Bug 与边界风险详情及修复方案

### BUG-1：HTML 预览缺少体积上限检查且同步全量读盘

* **位置**：`app/api/files/[...path]/route.ts:445-451`、`lib/file-types.ts:4`
* **现状**：
  * `lib/file-types.ts:4` 定义了 `export const HTML_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;`，但全局检索显示**生产代码无任何引用**（仅 `components/FileViewer.test.mjs:203` 中局部重复定义）。
  * `streamFile()` 在 `type=raw` 返回 `text/html` 且无 `Range` 头时，直接同步读入整个文件并拼接 polyfill：
    ```ts
    if (!rangeHeader && contentType.startsWith("text/html")) {
      const html = injectSandboxedHtmlPolyfill(fs.readFileSync(filePath, "utf8"));
      return new Response(html, {
        status: 200,
        headers: { ...headers, "Content-Length": String(Buffer.byteLength(html)) },
      });
    }
    ```
* **风险**：
  * 用户点击预览几十 MB 的单文件 HTML（如打包后的报表、导出的长会话 HTML、coverage 产物）时，`fs.readFileSync` 会同步卡死 Node 主线程，且 UTF-8 解码 + 字符串拼接 + `Buffer.byteLength` 会产生数倍瞬时堆峰值。
* **修复方案**：
  1. 将 `streamFile` 改为 `async function streamFile(...)`。
  2. 在 `text/html` 注入分支前校验 `stat.size > HTML_PREVIEW_MAX_BYTES`：
     * 超限时返回 `413 Payload Too Large`（JSON 或纯文本提示，与 `IMAGE_PREVIEW_MAX_BYTES` / `DOCX_PREVIEW_MAX_BYTES` 行为一致），或退回流式原样返回（不注入 polyfill，仍保留 `CSP: sandbox allow-scripts`）。
  3. 将 `fs.readFileSync(filePath, "utf8")` 替换为 `await fs.promises.readFile(filePath, "utf8")`。
* **验收标准**：新增路由单测，验证 >10MB HTML 不会触发全量内存读取与阻塞，<=10MB HTML 仍正常注入 storage polyfill。

---

### BUG-2：`MermaidBlock` 多图并发渲染时的全局配置竞态

* **位置**：`components/MermaidBlock.tsx:58-76`
* **现状**：
  * 每个挂载的 `MermaidBlock` 在 `useEffect` 中独立执行：
    ```ts
    const { default: mermaid } = await import("mermaid");
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme: isDark ? "dark" : "default" });
    const parsed = await mermaid.parse(code, { suppressErrors: true });
    const result = await mermaid.render(id, code);
    ```
* **风险**：
  * `mermaid.initialize()` 修改的是库内全局单例状态，`mermaid.render()` 也会操作临时 DOM 节点进行 SVG 排版测量。同一条消息包含多张 Mermaid 图、或在渲染中途切换主题时，并发调用容易出现配置覆盖、ID/测量容器冲突或偶发渲染失败，且每张图都重复初始化。
* **修复方案**：
  1. 新增 `lib/mermaid-runtime.ts`，封装单例加载、主题缓存与串行渲染队列：
     ```ts
     let mermaidPromise: Promise<typeof import("mermaid")["default"]> | null = null;
     let initializedTheme: "dark" | "default" | null = null;
     let renderQueue: Promise<unknown> = Promise.resolve();

     export function renderMermaidDiagram(code: string, isDark: boolean): Promise<string> {
       const task = renderQueue.then(async () => {
         mermaidPromise ??= import("mermaid").then((m) => m.default);
         const mermaid = await mermaidPromise;
         const theme = isDark ? "dark" : "default";
         if (initializedTheme !== theme) {
           mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme });
           initializedTheme = theme;
         }
         const parsed = await mermaid.parse(code, { suppressErrors: true });
         if (!parsed) throw new Error("Invalid Mermaid diagram");
         const id = typeof crypto !== "undefined" && "randomUUID" in crypto
           ? `mermaid-${crypto.randomUUID()}`
           : `mermaid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
         const { svg } = await mermaid.render(id, code);
         return svg;
       });
       renderQueue = task.catch(() => undefined);
       return task;
     }
     ```
  2. `MermaidBlock` 直接调用 `renderMermaidDiagram(code, isDark)`，保留现有的 `cancelled` 卸载守卫。
* **验收标准**：在单条消息内同时渲染 5+ 张不同类型 Mermaid 图并在渲染过程中快速切换深浅色，所有图表均正确匹配最终主题且无报错。

---

### BUG-3：`/api/file-index` 非 Git 目录同步遍历阻塞主线程 + 缓存满全清空

* **位置**：`app/api/file-index/route.ts:72-104, 138-148`
* **现状**：
  1. 当目录非 Git 仓库或 `git ls-files` 失败时，回退到 `listWithWalk(cwd)`，内部使用 `fs.readdirSync(abs, { withFileTypes: true })` 同步 BFS 遍历最多 **50,000 个文件 / 深度 8 层**。
  2. 缓存满 20 个目录时直接执行 `if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();`。
  3. 缺少同 `cwd` 的 in-flight 去重，缓存刚过期时前端连续击键可能并发触发多次 `git ls-files` 或目录遍历。
* **风险**：
  * 大型非 Git 目录下触发 `@` 补全会直接冻住整个 Node.js 事件循环，导致所有在线 Agent 的 SSE 推流和终端连接停顿。
  * 多项目/worktree 切换超过 20 个目录时发生缓存雪崩。
* **修复方案**：
  1. 将 `listWithWalk(cwd)` 改为基于 `fs.promises.readdir(abs, { withFileTypes: true })` 的异步 BFS，控制并发度（例如每批并发 8 个目录），并使用游标索引代替 `queue.shift()`（避免队列大时 `O(n)` 头部搬移）。
  2. 缓存改为真 LRU：命中时 `cache.delete(cwd); cache.set(cwd, cached);`，超限时循环删除 `cache.keys().next().value` 直到低于上限。
  3. 新增 `inFlight = new Map<string, Promise<FileListing>>()` 合并并发冷查询。
  4. 将第 128 行 `fs.statSync(cwd)` 一并改为 `await fs.promises.stat(cwd)`。
* **验收标准**：构造含 10,000+ 文件的非 Git 测试目录，并发发起 `/api/file-index` 与心跳 SSE 请求，验证 SSE 延迟无明显毛刺，且 21 个目录访问仅淘汰最久未用的 1 个条目。

---

### BUG-4：Hooks 清理 Ref 竞态与轮询 Hook 隐式依赖

* **位置**：
  * `hooks/useAgentSession.ts:5581-5597`（6 条 `react-hooks/exhaustive-deps` 告警）
  * `hooks/useBackgroundCommands.ts:52`、`hooks/useDevServers.ts:60`、`hooks/useScheduledTasks.ts:54`
  * `components/AppShell.tsx:678`、`components/FileViewer.tsx:1525`
* **现状与风险**：
  * **三个轮询 Hook**：在 `act` / `run` 回调里写了 `if (cwdRef.current === cwd) setActionError(...)`，但依赖数组故意没写 `cwd`，目前仅因为 `refresh` 恰好随 `url`（含 `cwd`）重建才没有拿到过期闭包。这是脆弱的隐式耦合，一旦未来优化 `usePolledJson` 让 `refresh` 引用稳定，就会立刻变成「切项目后旧项目的错误提示覆盖新项目」的真实 Bug。
  * **`useAgentSession.ts` 卸载 cleanup**：在 cleanup 内直接读 `navigationChainRef.current`、`contextLoaderRef.current` 等多个 Ref，虽大多为稳定实例 Ref，但与 `viewSnapshotRef.current` 混在一起触发 6 条告警，掩盖了真正需要注意的依赖变化。
  * **`FileViewer.tsx:1525`**：`useMemo` 依赖数组中 `prismReady` 并未在函数体内显式引用（靠其变更触发 `PrismLight` 重渲染），语义隐蔽且产生告警。
* **修复方案**：
  1. 在 `useBackgroundCommands`、`useDevServers`、`useScheduledTasks` 的回调入口先捕获 `const requestCwd = cwdRef.current;`，收尾时判断 `if (cwdRef.current === requestCwd)`，从根源消除对闭包 `cwd` 的依赖。
  2. 在 `useAgentSession.ts` effect 顶部为稳定管理器 Ref（`contextLoader`、`contextRefreshScheduler`、`shadowLifecycle`、`navigationChain`、`navigationGeneration`）创建局部常量供 cleanup 使用；`AppShell.tsx:678` 补上 `router` 依赖。
  3. `FileViewer.tsx` 在 `useMemo` 中根据 `prismReady` 显式决定传给 `SyntaxHighlighter` 的 `language`（未就绪时传 `"text"`），消除无用依赖告警并让渲染条件显式化。

---

### BUG-5：长运行内存边界补全（路径缓存 & PlantUML 审批集）

* **位置**：`lib/session-reader.ts:518-526`、`components/PlantUmlBlock.tsx:16`
* **现状**：
  * `__piSessionPathCache` 与 `__piPathToSessionIdCache` 无容量上限；长期运行并频繁由外部 CLI 产生/删除大量临时会话时，已删除的映射会滞留内存。
  * `PlantUmlBlock.tsx` 的模块级 `approvedSources = new Set<string>()` 保存完整图表源码且永不淘汰。
* **修复方案**：
  * 为 `__piSessionPathCache` / `__piPathToSessionIdCache` 增加上限（例如 4,096 条 LRU），并在 `listAllSessions()` 完整扫描后剔除不再存在的陈旧条目。
  * `PlantUmlBlock.tsx` 的 `approvedSources` 改为有界 LRU（例如最多 200 条）或存稳定摘要键而非整段长文本。

---

## 3. 性能优化方案详情

### PERF-1：消除工具流式更新期间 `ChatWindow` 的 O(N) 重复扫描（高性价比）

* **位置**：`hooks/useAgentSession.ts:3779`、`components/ChatWindow.tsx:1056-1111, 1189-1196`、`components/MessageView.tsx:735-742`
* **根因链路**：
  1. `bash` / `powershell` / `codemode` 流式输出时，每 150ms 触发一次 `tool_execution_update` -> `setActiveToolResults(new Map(prev))`。
  2. `ChatWindow.tsx:1056` 的 `messageRenderIndex` 依赖 `activeToolResults`，每次更新都会：
     * 从头遍历整个 `messages` 数组；
     * 对每一轮重新执行 `extractTurnWrittenFiles()`；
     * 产出一个新的 `toolResults` Map 引用。
  3. `ChatWindow.tsx:1189-1196` 的 `liveSessionArtifacts`（`collectSessionArtifacts`）和 `sessionMutationCount`（`countSessionFileMutations`）依赖 `messageRenderIndex.toolResults`，同样每 150ms 全量扫描全会话消息并执行正则匹配与路径解析。
  4. `MessageView.tsx:735-742` 的 `toolCallDurations` 遍历全量 `toolResults` Map，而不是只读取本消息包含的 `toolCallId`。
* **优化方案**：
  1. **拆分静/动两层索引**：
     * `historicalMessageIndex = useMemo(..., [messageCwd, messages, turnAnchors])`：仅基于已落盘/已定型的 `messages` 计算 `historicalToolResults`、`visibleRefIndexByMessage`、`visibleCount`、`writtenFilesByFinalAssistant`。流式工具中间态更新时 **0 重算**。
     * `effectiveToolResults`：仅在 `activeToolResults.size > 0` 时基于 `historicalToolResults` 浅合并（或提供一个轻量 `getToolResult(id)` 查找视图），且只在 `activeToolResults` 中存在**非 `isPartial` 的新完成结果**时才重新计算 `writtenFiles`。
  2. **产物统计跳过流式中间态**：
     * `collectSessionArtifacts` 和 `countSessionFileMutations` 仅依赖 `messages` 与已完成的工具结果（过滤掉 `isPartial: true` 的 `activeToolResults`，或单独维护 `completedActiveToolResults`）。
  3. **缩小 `MessageView.toolCallDurations` 遍历范围**：
     * `MessageView.tsx:735-742` 改为仅遍历当前消息 `allBlocks` 中的 `toolCall` 块，按 `toolResults?.get(block.toolCallId)` 取耗时，复杂度从 `O(全会话工具数)` 降至 `O(单条消息工具数)`。
* **验收标准**：在含 100+ 轮对话的会话中执行持续 10 秒高频输出的长 `bash` 命令，用 Chrome Performance Profiler 验证期间 `collectSessionArtifacts` 与 `extractTurnWrittenFiles` 调用次数降为 0（直到工具结束）。

---

### PERF-2：进一步拆分首屏 JS Bundle（目标削减 25%–35%）

* **位置**：`components/SessionSidebar.tsx`、`components/ChatWindow.tsx`、`components/AppShell.tsx`、`components/ChatInput.tsx`
* **现状测量**：
  * 当前 `.next/static/chunks/app/page-81f8857833f4198c.js` 未压缩体积 **1,296 KB**（约 1.28 MB raw / 331 KB gzip / 255 KB brotli）。
  * 仍有超过 **8,200 行**的非首屏核心交互组件被静态导入并打进首屏 chunk：
    * `components/FileExplorer.tsx`（2,111 行）— 侧栏文件视图，仅打开文件面板时渲染
    * `components/TeamSidebarSection.tsx`（1,614 行）— 团队侧栏分区，仅切换团队视图/有团队时渲染
    * `components/ChatMinimap.tsx`（1,378 行）— 右侧大纲轨道，移动端不展示，桌面端也可延后水合
    * `components/WorkspaceHud.tsx`（1,355 行）— 工作区 HUD，内部多个详情抽屉可按需加载
    * `components/DirectoryPicker.tsx`（455 行）、`components/BranchNavigator.tsx`（435 行）、`components/TrashPanel.tsx`（412 行）、`components/MessageStash.tsx`（287 行）、`components/ToolSettingsDialog.tsx`（204 行）— 均在显式点击后挂载
* **优化方案**：
  * **第一批（零视觉变化，纯弹窗/切 Tab）**：将 `FileExplorer`、`TeamSidebarSection`、`TrashPanel`、`DirectoryPicker`、`BranchNavigator`、`MessageStash`、`ToolSettingsDialog` 全部改为 `next/dynamic(..., { ssr: false })`。
    * 注意：`FileExplorer` 暴露了 `FileExplorerHandle` ref，可用包装组件或 `forwardRef` 透传 `ref`，避免 `next/dynamic` 丢失 ref。
  * **第二批（延后非关键辅助区）**：将 `ChatMinimap` 改为按需 `dynamic` 加载（仅在 `!isMobile && messages.length > 0` 时加载），把 `ChatInput` 中的 `InputPalettes`（`@` / `/` 弹窗）按首次触发延迟加载。
* **验收标准**：运行 `npm run build`，对比 `.next/static/chunks/app/page-*.js` 原始体积、gzip/brotli 体积以及首屏实际下载 JS 总字节数；确保相关 E2E 用例（文件树、回收站、分支导航、团队侧栏、移动端 390px）全部通过。

---

### PERF-3：后端剩余 API 同步文件 I/O 异步化与流式导出

* **位置**：
  * `app/api/files/[...path]/route.ts:600, 755, 841`（`statSync`、`readdirSync`）
  * `app/api/sessions/[id]/export/route.ts:116-135`（`mkdtempSync`、`readFileSync`、`rmSync`）
  * `app/api/plugins/route.ts:250-255`、`app/api/skills/route.ts:55`
* **优化方案**：
  1. **文件路由异步化**：将 `GET /api/files/[...path]` 中的 `fs.statSync` 改为 `await fs.promises.stat`，`type=list` 的 `fs.readdirSync` 改为 `await fs.promises.readdir`，`type=watch` 回调内的 `fs.statSync` 改为异步 `fs.promises.stat`（并配合防重入/coalesce 标志避免目录高频变动时堆积 stat）。
  2. **会话导出流式化**：`app/api/sessions/[id]/export/route.ts` 改为 `await fs.promises.mkdtemp(...)`，导出完成后通过 `ReadableStream` + `fs.createReadStream(outputPath)` 流式输出响应，在流的 `close`/`cancel`/`error` 时再异步 `fs.promises.rm(tempDir, { recursive: true, force: true })`，消除整份导出 HTML 同步读入堆内存的峰值与阻塞。
  3. **低频管理接口顺带清理**：`plugins`、`skills` 路由中的 `statSync`/`readFileSync` 统一换为 `fs.promises.*`。

---

### PERF-4：高频状态外置到轻量 Store，缩小 `ChatWindow` 重渲染半径

* **位置**：`hooks/useAgentSession.ts`（5,791 行）、`components/ChatWindow.tsx`（2,783 行）
* **现状**：
  * 项目已经成功将流式文本增量抽离到了 `streamingStore` + `useStreamingSelector`，有效避免了逐 token 重渲染 `ChatWindow`。
  * 但 `agentPhase`（工具执行进度文本）、`activeToolResults`、`toolClocks` 仍保留在 `useAgentSession` 的顶层 `useState` 中。工具流式执行期间，状态每次变化都会触发 `ChatWindow` 整组件重执行。
* **优化方案**：
  1. 复用现有 `streamingStore` 模式，引入 `liveActivityStore`（基于 `useSyncExternalStore`），承载 `agentPhase`、`activeToolResults`、`toolClocks`。
  2. 仅由状态栏组件（阶段提示）与活跃工具对应的 `ToolCallBlock` 按 `toolCallId` 精准订阅自己的进度与计时。
  3. 中长期按职责将 `useAgentSession.ts` 拆分为独立子模块（`useSessionTransport` SSE/租约、`useSessionPagination` 翻页/快照、`useSessionCommands` 发送/中止/分支），同时提升 TypeScript 类型检查与开发期 HMR 速度。

---

### PERF-5：清理 76 条 ESLint 警告与死代码

* **现状**（`npm run lint` 实测：0 errors, 76 warnings）：
  * `@typescript-eslint/no-unused-vars`：64 条（含 `lib/rpc-manager.ts` 中的 7 条死常量/未用导入、`lib/session-fork.ts`、`lib/session-search.ts`、`lib/worktree.ts`、`public/sse-broker.js` 等）
  * `react-hooks/exhaustive-deps`：11 条（见 BUG-4）
  * `@next/next/no-location-assign-relative-destination`：1 条（`lib/notification-navigation.ts:20`，属于无应用内监听时的刻意回退，可添加精准的 `eslint-disable-next-line` 并附注释说明原因）
* **收益**：将 lint 警告压到 0，防止真正危险的 Hooks 依赖遗漏淹没在几十条历史警告里。

---

## 4. 建议执行批次

建议按**低风险高收益 -> 中等改动 -> 架构演进**分三个批次落地：

| 批次 | 包含条目 | 预估工作量 | 验证方式 |
|---|---|---|---|
| **批次 1（快速止血与防阻塞）** | `BUG-1`（HTML 体积限制+异步读）、`BUG-2`（Mermaid 串行队列）、`BUG-3`（file-index 异步 BFS + LRU + in-flight 合并）、`BUG-4`（Hooks 依赖与 cleanup 修复）、`BUG-5`（缓存上限） | 0.5–1 天 | `npm test` + 新增对应单测 + `npm run lint` |
| **批次 2（核心体验与体积提速）** | `PERF-1`（拆分动静索引，消除工具输出期 O(N) 扫描）、`PERF-2` 第一批（低频侧栏/弹窗 `next/dynamic`）、`PERF-3`（files/export 异步流式化） | 1–1.5 天 | `npm run build` 对比首屏 chunk + Chrome Profiler + `npm run test:e2e` |
| **批次 3（架构解耦与清零告警）** | `PERF-2` 第二批（`ChatMinimap` / `InputPalettes` 懒加载）、`PERF-4`（高频活动状态外置 `useSyncExternalStore` + `useAgentSession` 拆分）、`PERF-5`（76 条 lint 警告清零） | 2–3 天 | 全量 `npm test` + `npm run test:e2e` + `npm run lint`（0 warning） |
