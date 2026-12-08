# 性能与资源占用排查方案（2026-12-08）

本方案合并七轮排查：首屏产物体积、服务端轮询与重复工作、生产进程实况（`vmmap` / `sample`）、大会话构成分析、生产日志打点与清理审计，以及第 9 节实施后的第六轮复核和第七轮补充排查（见第 10 节）。对象是 `0.20.0-merge.10` 的**已部署产物**（`~/.local/share/pi-web-runtime/releases/0.20.0-merge.10`，构建于 2026-12-08 13:58，进程 PID 81025，13:59:34 启动）；第七轮的对象是**当前工作树**（第 9 节的实现已在工作树，尚未部署）。每条标了**验证状态**；已被证伪或已实现的说法单独列在第 7 节，避免重复跟进。

**最新修复与验收见第 15 节，整体优化记录见第 13 节。** 更早章节保留各轮原始测量和当时状态，不作为最终完成状态。

## 0. 验证口径

- **产物实测**：对已部署的 `.next/static/chunks` 逐文件 `gzip -c | wc -c`；chunk 内容用字符串探针定位（Prism 主题色、语言包原文）。首屏 chunk 清单取自服务器返回的 `/` HTML 的 `<script src>` / `<link href>`，不是猜的。
- **进程实测**：`ps -o %cpu,rss`、`ps -M`（逐线程）、`vmmap --summary`（物理占用与换出）、`sample <pid> 4`（栈采样）。
- **浏览器实测**：在用户已登录的标签页里跑 `PerformanceObserver(longtask)`、rAF 帧间隔、resource timing、`fetch` 探针计时。
- **离线脚本实测**：用 SDK 自己的 `loadEntriesFromFile()` 量堆；逐行统计 JSONL 的类型构成与字节分布。
- **生产日志**：`~/.local/share/pi-web-runtime/prod.log` 里的 `request_diagnostic` 打点（7.5 小时 3,564 条），按 stage 聚合 `elapsedMs` 的 p50 / p95 / max。
- **静态**：代码阅读 + `grep` 定位调用点。
- **未做**：`npm test`、e2e、浏览器 profiler 采样、流式渲染帧率（见第 8 节）。

## 1. 结论总览

| 编号 | 优先级 | 问题 | 验证状态 | 规模 |
|---|---|---|---|---|
| P0-1 | P0 | 大会话 wrapper 不截断，单个 300MB 会话吃掉 456MB 堆 | **已实测** | M |
| P0-2 | P0 | 存活 wrapper 没有总内存预算，只按空闲时长回收 | **已实测** | S |
| P0-3 | P0 | `shadow-mind-event` 每轮写一条，10,270 条里 93.8% 是"我跳过了" | **已实测**（修复在扩展侧） | S |
| P1-1 | P1 | Prism 主题未 tree-shake，47 个主题文件进了首屏 | **已实测** | XS |
| P1-2 | P1 | katex 静态引入（75K gz + 全局 CSS） | **已实测** | S |
| P1-3 | P1 | xterm 静态引入（80K gz） | **已实测** | S |
| P1-4 | P1 | 中英两份语言包都打进首屏 | **已实测** | M |
| P1-5 | P1 | `SettingsPanel` / `DebugPanel` 静态引入 | 代码核对 | S |
| P1-6 | P1 | parse5 / hast-util-raw 内联在首屏（157K gz） | **已实测** | S |
| P2-1 | P2 | teams 文件每 2.5s + 5s 各整份读一遍再解析 | **已实测** | S |
| P2-2 | P2 | 内容索引持久化是整份重写 | **已实测** | S |
| P2-3 | P2 | `/api/sessions` 有 6 处调用不带 `?summary=1` | 代码核对 | XS |
| P2-4 | P2 | `/api/servers` 每次请求重读 launch 配置，无 mtime 缓存 | 代码核对 | XS |
| P2-5 | P2 | `publishDirectoryRevision` 每请求对每个会话 stringify 两次 | 代码核对 | S |
| P3-1 | P3 | 服务端不支持 brotli，客户端给了 `br` 也回 gzip | **已实测** | XS |
| P3-2 | P3 | polyfills 39K gz，由 `browserslist` 驱动 | **已实测** | XS |
| P3-3 | P3 | `public/*.test.mjs` 被当静态资源发布 | 代码核对 | XS |
| P3-4 | P3 | 终端 backlog 是 O(n) 字符串拼接 | 代码核对 | XS |
| P3-5 | P3 | `/api/sessions` 首次调用 1.5s（路由冷启动，非扫描） | **已实测** | XS |
| P3-6 | P3 | `proxyClientMaxBodySize: "128mb"`，一次大上传缓冲 ~100MB | 代码核对 | XS |
| P1-7 | P1 | FileViewer / TeamBoardViewer / SubagentViewer / DevServerViewer 静态引入，但都只在打开时渲染 | **已实测**（第七轮） | S |
| P1-8 | P1 | `settings.css`（57K raw）挂在全局，只有懒加载的设置面板用 | **已实测**（第七轮） | XS |
| P1-9 | P1 | xterm CSS 由 `globals.css` 全局引入，终端组件却已懒加载 | **已实测**（第七轮） | XS |
| P1-10 | P1 | Noto Sans Mono 预载了中文用不上的西里尔子集 | **已实测**（第七轮） | XS |
| P2-6 | P2 | services 启动耗时占比高；第八轮探针已确认默认 jiti 转换缓存可命中 | 阶段耗时实测；缓存复核见第 11 节 | M |

---

## 2. P0：内存

### P0-1 大会话 wrapper 不截断

**现象**：生产进程物理占用 **2.3 GB**，峰值 **3.5 GB**，其中 **1.6 GB 已被系统换出**。`ps` 看到的 RSS 只有 580 MB，容易误判成"内存不高"。

**证据**

```
$ vmmap --summary 81025
Physical footprint:         2.3G
Physical footprint (peak):  3.5G
Writable regions: resident=738.0M(18%) swapped_out=1.6G(40%)

App-Specific Tag 16    577.4M resident   1.1G swapped   ← V8 堆
Malloc Large             4.3M resident   316.3M swapped
Malloc Small            66.9M resident    67.5M swapped
Stack                   288K resident                    ← 22 个区域
```

**机制**：SDK 的 `SessionManager` 无条件保留全量历史。

```js
// @earendil-works/pi-coding-agent/dist/core/session-manager.js
fileEntries = [];        // loadEntriesFromFile() 把每一行 parse 成对象后 push 进来
byId = new Map();        // 再加一份索引
```

读文件本身是流式的（`readSync` + `StringDecoder`），所以不是"一次读成大字符串"，但**结果全留在内存，没有任何裁剪**。

用 SDK 自己的函数量那个 300.8 MB / 31,200 行的会话：

```
entries: 31197, parseMs: 938
heapUsed: 7.1MB → 462.7MB   (+455.7MB)
rss:      56MB  → 578.9MB   (+523MB)
```

> **实施复核**：这里只说明模型上下文可截断，不代表现有可写 `SessionManager` 可以直接裁剪。SDK `_rewriteFile()` 遍历 `fileEntries` 重写磁盘；`SessionDiskInspector` 又用 `getEntries()` 与完整 JSONL 严格比对。直接裁剪会破坏两条边界。见第 9 节的处理层分层约束。
**为什么能截断**：模型本来就只能看到最后一段。`buildContextEntries()` 的投影是「最新压缩条目 + 从 `firstKeptEntryId` 起的保留段 + 之后的条目」，压缩之前的原始消息它看不到。

该会话的实测构成：

| 位置 | 行号 | 偏移 |
|---|---|---|
| 最后一次压缩（第 52 次） | 30,233 | 291.9 MB |
| 它的 `firstKeptEntryId` 指向 | **30,159** | — |
| 文件末尾 | 31,200 | 300.8 MB |

**从 `firstKeptEntryId` 到末尾：1,041 行、9.6 MB，占全文件 3.2%。省 291.2 MB（96.8%）。**

按 456 MB 等比例折算，截断后约 **15 MB**；加载耗时 938 ms → 约 30 ms。

**生产日志实证**（`prod.log` 的 `request_diagnostic`，7.5 小时 3,564 条）：

| stage | n | 中位 | p95 | 最大 |
|---|---|---|---|---|
| `runtime_start` | 116 | 2 ms | **795 ms** | **2,916 ms** |
| `replay_subscription` | 282 | 0 ms | 135 ms | 2,916 ms |
| `disk_freshness` | 90 | 1 ms | 31 ms | 2,045 ms |
| `mcp_preparation` | 74 | 3 ms | 43 ms | 2,045 ms |

超过 300 ms 的 25 条**全部落在大会话上**：`01a22f5d`（300 MB）2,045 ms、`01a2542f` 2,916 ms、`01a2542f-1a5a`（21,796 条）1,090 ms / 1,014 ms。中位 2 ms 说明多数会话走缓存，只有大会话踩这条路径——**这就是 P0-1 要消掉的尾延迟**，也是"截断后加载耗时下降"这个推断的生产侧证据。

**字节都花在哪**（两个最大会话）：

| 会话 | 大小 | `message` 占比 | 备注 |
|---|---|---|---|
| qfang leader | 300.8 MB | 84.9%（232.5 MB） | 52 条 `compaction` 占 20.4 MB（每条 390 KB） |
| godot-dao-chronicle | 203 MB | **99.8%** | 28 行超过 2 MB，最大单行 **9.4 MB** |

大行的内容是图片，**base64 直接内联在 JSONL 里**：

```json
{"type":"image","data":"iVBORw0KGgo…(2,963,324 字符)","mimeType":"image/png"}
```

pi-web 已经做了客户端优化——历史图片走 `/api/sessions/<id>/entries/<entryId>/tool-result-image?blockIndex=N` 按需加载（[lib/session-reader.ts:1066](file:///Volumes/syy2t/project/pi-web/lib/session-reader.ts#L1066)），浏览器拿不到内联 base64。**但服务端没有**：wrapper 打开会话时仍把全部 base64 读进堆。

**修法**：复用 [lib/session-fork-truncate.ts](file:///Volumes/syy2t/project/pi-web/lib/session-fork-truncate.ts) 已有的机器，它在 fork 路径上已经这么做了：

- `planForkCut(branch)` —— 找路径上最后一个带 `firstKeptEntryId` 的 compaction，缺失时返回 `null`（不改动原行为）
- `forkPlanFor(branch)` —— 算切点
- `scanForkSource(filePath, cut)` —— 一次顺序扫描定位 `firstKeptEntryId` 那一行，同时收集边界之前的会话级条目
- `shouldTruncateFork(sizeBytes, retainedBytes)` —— 32 MB 阈值
- `FORK_TRUNCATE_MIN_BYTES = 32 * 1024 * 1024`

**待设计方向**：wrapper 只常驻最新压缩所需热区，完整历史按需从磁盘读取。当前 SDK 不提供安全的冷热存储接口，不能直接在构造 `SessionManager` 时少喂条目；具体约束见第 9 节。

**目标：截断只发生在处理层，磁盘 JSONL 不改。** 需要显式实现以下边界，不能认为会自动成立：

- 内容索引继续以原文件 offset 读取完整历史，活跃 wrapper 的历史接口也要接入这条路径。
- 老分支不在热区时，从磁盘重建目标分支；切换和并发提交必须串行，保留外部写入检查。
- SDK 的迁移、整文件重写、统计及扩展历史读取要保留完整语义；否则不能裁掉 `fileEntries`。
- 随压缩推进热区边界，旧区对象没有其他引用后才会被 GC 回收；文件体积不变。

**定位切点**：内容索引里每条都有 offset，直接查 `firstKeptEntryId` 的 offset 再 seek 过去，比 `scanForkSource` 的顺序扫描快。但索引不保证永远新鲜，先按 fork 那套顺序扫描做，实测够快再换索引查找。

**风险 / 边界**：

- 该会话全文只有 **1 个分叉点**，在第 22,884 行——**在最后一次压缩之前**。截断后那条老侧枝（第 22,889 行）wrapper 里就没了，BranchNavigator 跳过去会找不到。处理方式照抄 `ForkTruncationMismatch` 那套：**请求的 leaf 不在截断窗口内时退回整份加载**，而不是报错。
- 压缩条目自身必须保留（该文件里 915 KB，存的是摘要）。
- 截断后必须复核 `getBranch(leafId)` 仍包含那个压缩条目，否则退回——fork 路径已有这个安全网。

**验证**：打开该会话后 `vmmap --summary` 的物理占用应下降；**文件字节数与行数不变**（确认只截处理层）；`/context?tail=50` 返回内容不变；对老分支 leaf 请求 `/context?leafId=` 仍能拿到内容（走退回路径）。

---

### P0-2 存活 wrapper 没有总内存预算

**现象**：回收只看**单个会话的空闲时长**，不看总量。

**机制**（[lib/rpc-manager.ts](file:///Volumes/syy2t/project/pi-web/lib/rpc-manager.ts)）：

```
DEFAULT_SESSION_IDLE_TIMEOUT_MS  = 10 分钟
LARGE_SESSION_IDLE_TIMEOUT_MS    =  2 分钟   （≥ LARGE_SESSION_BYTES）
MEDIUM_SESSION_IDLE_TIMEOUT_MS   =  5 分钟   （≥ 8 MB）
```

空闲 wrapper 上限 6 个，运行中、等待输入、有子代理、有活跃租约的绝不回收。

**问题**：6 个大会话同时在世就是 6 × 456 MB。用户切来切去时，旧 wrapper 还没到 2 分钟，新的已经建好了。

**修法**：加一条总量约束——存活 wrapper 的会话文件总字节超过阈值（比如 256 MB）时，按 LRU 提前淘汰最久未用的那个。与 P0-1 互补：P0-1 把单个压到 15 MB，P0-2 兜住"很多个中等会话"的情况。

**验证**：连续打开 4 个大会话，`vmmap` 物理占用不应线性累加。

---

### P0-3 `shadow-mind-event` 每轮写一条

**现象**：Shadow 默认关闭，但那个会话里有 **10,270 条** `shadow-mind-event`，占全文件条数的 33%。

**开关确实生效了——证据就在事件自己里面**，每条都写着 `reason: "paused"`。

**机制**（`pi-shadow-mind@0.1.23`，`dist/index.js`）：

```js
// onHeartbeat()，:9043
if (this.paused || !ctx.model) {
  this.record("heartbeat-skipped", {
    reason: this.paused ? "paused" : "no-model",
    modelCalls: this.modelCalls
  });
  return;                    // ← 评估跳过了，日志没跳过
}

// record()，:9304
record(kind, data) {
  const event = { at, kind, epoch: this.epoch, data };
  this.recentEvents.push(event);
  if (this.recentEvents.length > 20) this.recentEvents.shift();   // 内存只留 20 条
  this.sessionLifetime.run(
    () => this.pi.appendEntry("shadow-mind-event", event)          // 磁盘每条都追加
  );
}
```

调用点是 `pi.on("turn_end", ...)`——**每一轮助手回复结束都会走到**。

**数字对得吓人**：

| | |
|---|---|
| assistant 消息数 | **9,635** |
| shadow-mind-event 条数 | **10,270** |

基本一比一。明细：

```
  8193  heartbeat-skipped / paused              ← 有工具活动，Shadow 暂停 → 记一条"我啥也没干"
  1441  heartbeat-skipped / no-tool-activity    ← 这轮没工具，记一条
   168  final-response-skipped / paused
   119  session-config
   119  runs-aborted / paused
   112  runs-aborted / session-shutdown
   100  runs-aborted / new-user-input
    21  final-response-skipped / no-final-assistant-text
```

**9,634 条（93.8%）是纯粹的"我跳过了"日志。** 每天都在写：

```
12-01  874    12-03 1044    12-05 1516    12-07 2147
12-02 1001    12-04 1562    12-06 1274    12-08  855（当天未过完）
```

**字节小不等于没事**：这 10,270 条只占 2.5 MB，但**条数占 33%**，而成本按条数走——全量加载要 parse、内容索引扫描要走过、fork 要复制。

pi-web 侧已经防御了**读取**：[lib/session-reader.ts:984](file:///Volumes/syy2t/project/pi-web/lib/session-reader.ts#L984) 的注释写着「shadow-mind-event、plan-mode-state… 不占 `tail`，但可能长达几百条」，读取时把它们排除在 tail 预算外。但文件本身还在长。

**修法**：改扩展，不改 pi-web。`paused` 分支不该记录，或者每个 `epoch` 只记一次（`this.epoch` 每次用户输入才 +1，所以"每轮一条"可以压成"每次输入一条"，降幅 90%+）。

**与 P0-1 的关系**：截断窗口（第 30,159 行起）里只有 **343 条** shadow-mind-event，占 10,270 条的 **3.3%**。P0-1 落地后，内存里的这部分噪音自动消失大半。

---

## 3. P1：首屏体积

**实测基线**：首屏 `<script>` + `<link>` 合计 **1004 KB gz**（JS 961K + CSS 43K）。

> **口径修正**：这是 HTML 引用清单的压缩合计，包含现代浏览器可能跳过的 nomodule polyfills，不能直接等同浏览器实际传输量。Prism 主题和 parse5 共用的 157K chunk 也不能按两个独立收益相加；修改后应按浏览器实际请求的去重资源统计。

```
 476K  app/page-222818a58434aecd.js       ← 应用本体 + 中英两份语言包（原文 1.69MB）
 157K  4574-e292f8c16e7990c2.js           ← Prism 47 个主题文件 + parse5
  80K  e868780c-ed8fa75e367bdffb.js       ← xterm
  75K  d3ac728e-7964f816a1ca64e5.js       ← katex
  66K  3794-de8718559825292f.js
  63K  4bd1b696-8cd12253b448cc13.js
  39K  polyfills-42372ed130431b0a.js
   4K  app/layout-3d9d833d64d189fb.js
   3K  webpack-dbc973e5f6830847.js
   0K  main-app-a98576891fdd8f60.js
--- CSS ---
  25K  5fa166d8c6546805.css               ← katex 字体/CSS + xterm CSS
   9K  88dd88e67240a247.css
   4K  8575c6a19dea4107.css               ← katex
   4K  bae8c0af58610ce7.css               ← katex
```

### P1-1 Prism 主题未 tree-shake（XS，最划算）

**证据**：`4574` chunk 里同时命中 monokai `#f92672`、darcula `#cc7832`、solarized `#859900`——项目只用 2 个主题。

**机制**：[components/FileViewer.tsx:7-8](file:///Volumes/syy2t/project/pi-web/components/FileViewer.tsx#L7-L8) 从 **CJS barrel** 导入：

```ts
import { vs } from "react-syntax-highlighter/dist/cjs/styles/prism";
import { vscDarkPlus } from "react-syntax-highlighter/dist/cjs/styles/prism";
```

`dist/cjs/styles/prism/` 下有 **47 个主题文件**，barrel 导入全部拉进来。

同仓库的 [components/CodeHighlight.tsx:11-12](file:///Volumes/syy2t/project/pi-web/components/CodeHighlight.tsx#L11-L12) 已经是正确写法：

```ts
import vs from "react-syntax-highlighter/dist/esm/styles/prism/vs";
import vscDarkPlus from "react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus";
```

**修法**：把 FileViewer 那两行改成 CodeHighlight 的写法。2 行，风险极低。

**验证**：重新构建后 `4574` chunk 的 gzip 尺寸应明显下降；用同样的颜色探针确认 monokai / darcula / solarized 不再命中。

---

### P1-2 katex 静态引入（S）

**证据**：`d3ac728e` chunk 75K gz；3 个 CSS 文件含 katex 字体与样式（`app/layout.tsx:6` 全局引入 `katex/dist/katex.min.css`，23,827 字节）。

**补充（第五轮）**：`.next/static/media/` 里有 **60 个 KaTeX 字体文件、共 1.5 MB**（AMS / Caligraphic / Fraktur / Main / SansSerif / Script / Size1-4 / Typewriter，每个三种格式）。浏览器只在真渲染到才下载，但那 60 条 `@font-face` 规则在关键路径的 25K gz CSS 里。

**机制**：[lib/markdown.ts:4](file:///Volumes/syy2t/project/pi-web/lib/markdown.ts#L4) 静态 `import rehypeKatex`，用在三处模块级插件数组（`:855`、`:888`、`:895`），另外 [components/ChatMinimap.tsx:5](file:///Volumes/syy2t/project/pi-web/components/ChatMinimap.tsx#L5) 和 `:297` 也引。

**修法**：按内容切换，**不要**用条件构造数组——那会让模块级常量失去引用稳定性，`MarkdownBody` 的块级 `memo` 会失效。正确做法是准备**两个模块级常量数组**，按正文是否含 `$` / `$$` 二选一：

```ts
const PLUGINS_WITH_KATEX = [/* ... */];
const PLUGINS_PLAIN = [/* ... */];
// 用 text.includes("$") ? PLUGINS_WITH_KATEX : PLUGINS_PLAIN
```

katex 本体走 `await import("katex")`，复用仓库已有的懒加载范式（[components/MermaidBlock.tsx:10](file:///Volumes/syy2t/project/pi-web/components/MermaidBlock.tsx#L10) 的 `React.lazy` 与 `:58` 的 `await import("mermaid")`）。

**风险**：`app/layout.tsx` 的全局 CSS 要一并改成按需，否则字体文件仍在首屏。

---

### P1-3 xterm 静态引入（S）

**证据**：`e868780c` chunk 80K gz；`5fa166d8c6546805.css` 含 xterm CSS。

**机制**：[components/AppShell.tsx:18](file:///Volumes/syy2t/project/pi-web/components/AppShell.tsx#L18) 静态引 `TerminalPanel` → `@xterm/xterm`（未压缩 480K）。

**修法**：`React.lazy(() => import("./TerminalPanel"))`。**注意**：这会改 `AppShell` 的导入结构，e2e 的终端标签路径要验。

---

### P1-4 中英两份语言包都打进首屏（M）

**证据**：`page` chunk 里同时命中英文原文（`Expand thinking blocks by default`）和中文原文（`等宽字体字重`、`高对比浅色`）。

**机制**：[lib/i18n/registry.ts:1-2](file:///Volumes/syy2t/project/pi-web/lib/i18n/registry.ts#L1-L2) 静态导入两份；[hooks/useI18n.tsx](file:///Volumes/syy2t/project/pi-web/hooks/useI18n.tsx) 的 `getMessages()` 把两份都构造出来。默认语言是 `zh-CN`，`en` 源文件 148K、`zh-CN` 109K。

**修法**：按当前语言动态导入对应包。要保住 `t()` 的平铺查表性能（[lib/i18n/format.ts:32](file:///Volumes/syy2t/project/pi-web/lib/i18n/format.ts#L32)，现在是 O(1)），不要在切换语言时重建整个 messages 对象。

**风险**：语言切换会有一次异步加载；首屏语言要在 HTML 里就定下来，否则会闪。

---

### P1-5 `SettingsPanel` / `DebugPanel` 静态引入（S）

**机制**：`SettingsPanel` 静态拉 `ModelsConfig`（2739 行）、`McpConfig`（2280 行）、`PluginsConfig`、`SkillsConfig`、`AgentsConfig`；[components/AppShell.tsx:74](file:///Volumes/syy2t/project/pi-web/components/AppShell.tsx#L74) 静态引 `DebugPanel`（2269 行）。

**修法**：都是"打开才用"的面板，`React.lazy` 即可。

---

### P1-6 parse5 / hast-util-raw 内联在首屏（S）

**实测**：`4574` chunk 原文 601K / **157K gz**。字符串探针命中 `hast-util-raw` 1 次、parse5 的 `openElement` 253 次、`Parser` 8 次。`node_modules/parse5` 本体 876K（`dist/tokenizer/index.js` 108K + `dist/parser/index.js` 112K），`npm ls parse5` 确认**不是直接依赖**，是传递依赖。

**机制**：[lib/markdown.ts:5](file:///Volumes/syy2t/project/pi-web/lib/markdown.ts#L5) 静态 `import rehypeRaw`，用在三处模块级插件数组（`:851`、`:884`、`:892`）。

**修法**：和 P1-2 同一个套路——正文里没有 `<` 时用不上它。准备两个模块级常量数组按 `text.includes("<")` 二选一，`rehype-raw` 本体走 `await import("rehype-raw")`。**同样不要用条件构造数组**，否则块级 `memo` 失效。

**风险**：原样标签、自闭合标签和注释都含 `<`，保守检测即可；`&amp;` 一类实体由 Markdown 自己处理，不需要 rehype-raw。加载之后仍须经过 sanitize，不能绕过安全过滤。

---

### P1-7 FileViewer / TeamBoardViewer / SubagentViewer / DevServerViewer 静态引入（S，第七轮）

**现象**：这 4 个组件都是条件渲染，却在 [components/AppShell.tsx](file:///Volumes/syy2t/project/pi-web/components/AppShell.tsx) 顶层静态 import：

| 组件 | 行数 | 静态 import | 渲染条件 |
|---|---|---|---|
| FileViewer | 1987 | `:10` | `:1650` `activeFileTab?.filePath` 为真才挂载 |
| SubagentViewer | 289 | `:19` | `:1736` `activeOverlayTab?.kind === "agent"` |
| DevServerViewer | 151 | `:23` | `:1692` `activeOverlayTab?.kind === "server"` |
| TeamBoardViewer | 687 | `:24` | `:1699` `activeOverlayTab?.kind === "board"` |

同文件 `:82-84` 的 TerminalPanel / SettingsPanel / DebugPanel 已经是 `dynamic()`，`.next/react-loadable-manifest.json` 里也只有那 3 个，这 4 个不在。

**实测**（对 `.next/static/chunks/app/page-*.js` 做字符串探针）：

- FileViewer.tsx 源码的 157 个字符串字面量，**91 个**出现在首屏 page chunk。
- prism-light 的核心 tokenizer 特征词命中（`tokenize`×6、`inside`×2、`alias`×2）—— [components/FileViewer.tsx:5](file:///Volumes/syy2t/project/pi-web/components/FileViewer.tsx#L5) 静态 `import SyntaxHighlighter from "react-syntax-highlighter/dist/esm/prism-light"`。
- **js-yaml 的完整 loader 也在首屏**：`bad indentation`×5、`unexpected end of the stream`×4、`duplicate key`×1 命中 chunk `9363`（284K raw / 88K gz，HTML 里 `async` 加载）。链路是 [components/FileViewer.tsx:26](file:///Volumes/syy2t/project/pi-web/components/FileViewer.tsx#L26) → [lib/frontmatter.ts:1](file:///Volumes/syy2t/project/pi-web/lib/frontmatter.ts#L1) `import { load } from "js-yaml"`。同仓库的 [lib/skill-frontmatter.ts:2](file:///Volumes/syy2t/project/pi-web/lib/skill-frontmatter.ts#L2) 已经改用底层 `parseEvents`。

**修法**：4 个都改 `dynamic(() => import(...))`，与 `:82-84` 一致；`lib/frontmatter.ts` 单独换 `parseEvents`。

**风险**：FileViewer 是 `@` 提及与文件面板的入口（AGENTS.md 记过 e2e `file-panel.mjs` 断言这条链路），改完必须跑 e2e。

---

### P1-8 `settings.css` 挂在全局（XS，第七轮）

**实测**：[app/layout.tsx:7](file:///Volumes/syy2t/project/pi-web/app/layout.tsx#L7) 静态 `import "./settings.css"`（57,445 字节），进了首屏 CSS `93c8b43a`（58,741 raw / **9.9K gz**，首屏 3 个 CSS 之一）。而 `.config-panel-*` 这些类只被 `components/SettingsUi.tsx` 用，SettingsUi 的消费方（SettingsPanel / ModelsConfig / McpConfig / …）全在懒加载的 SettingsPanel 里。

**修法**：把 `import "./settings.css"` 从 `layout.tsx` 挪进 `SettingsPanel.tsx`，让它跟着懒加载 chunk 走。

**边界**：`sidebar-menu.css`（18,282 字节）不要动——`SidebarMenu` 经 `FileExplorer` 在侧栏首屏就渲染。

---

### P1-9 xterm CSS 挂在全局（XS，第七轮）

**实测**：[app/globals.css:1](file:///Volumes/syy2t/project/pi-web/app/globals.css#L1) 是 `@import "@xterm/xterm/css/xterm.css";`（7,112 字节）。终端组件本身已经懒加载（chunk `e868780c`，322K raw），CSS 却还在首屏的 `cb616a278f`（142,497 raw / 26K gz）里，实测含 93 处 `xterm`。

**修法**：把这条 `@import` 挪进 `TerminalPanel.tsx`。

**已核对不用动**：KaTeX 那边是对的——[hooks/useMarkdownMath.ts:15](file:///Volumes/syy2t/project/pi-web/hooks/useMarkdownMath.ts#L15) 已经 `import("katex/dist/katex.min.css")` 动态加载；首屏 CSS 里的 `katex` 只是 `.markdown-body .katex` 几条布局规则。

---

### P1-10 字体预载了中文用不上的西里尔子集（XS，第七轮）

**实测**：[app/layout.tsx:11](file:///Volumes/syy2t/project/pi-web/app/layout.tsx#L11) `subsets: ["latin", "cyrillic"]`，首屏 HTML 两个 `<link rel="preload">`：`ec14413c594b3356-s.p.woff2` 31.3K（latin，`unicode-range` 以 `u+00??` 开头）+ `7deddc85b7ffd1dc-s.p.woff2` 18.1K（cyrillic，`u+0400-045f` 等），合计 49K。

应用是纯中文（[lib/i18n/registry.ts:4](file:///Volumes/syy2t/project/pi-web/lib/i18n/registry.ts#L4) 现在只注册 zh-CN），等宽字体栈是 `"Terminal Drawing", …, var(--font-noto-mono), …, 'PingFang SC', monospace`（[app/globals.css:1287](file:///Volumes/syy2t/project/pi-web/app/globals.css#L1287)），中文直接落到系统字体。

**修法**：`subsets` 只留 `latin`，省 18K。收益小，改动一行。

**不确定**：实际收益取决于用户会不会把 Noto Sans Mono 当等宽字体用；只删 cyrillic 是保守做法，连 latin 一起删要确认代码块和终端的等宽回退。
---

## 4. P2：服务端重复工作

### P2-1 teams 文件被反复整份读+解析（S）

**实测**：

| 请求 | 频率 | 响应 | 单次耗时 |
|---|---|---|---|
| `/api/teams?summary=1` | 5 s | 22.9 KB | 17–18 ms |
| 同上，带 ETag 的 304 | 5 s | 0 | 15 ms |
| `/api/agent/running` | 2.5 s | 22 KB | 15–16 ms |
| `/api/teams`（不带 summary） | 按需 | **1504 KB** | 85–91 ms |

离线量过 `listTeams()` 的 read+parse：`~/.pi/agent/pi-web-teams.json` **1,748,098 字节**，10 次平均 **11.85 ms**（1 队 / 16 成员 / 200 卡片，`MAX_CARDS_PER_TEAM = 200`）。

**两条路**：

- [components/SessionSidebar.tsx:387](file:///Volumes/syy2t/project/pi-web/components/SessionSidebar.tsx#L387) 每 5 s 拉 `/api/teams?summary=1`。[app/api/teams/route.ts](file:///Volumes/syy2t/project/pi-web/app/api/teams/route.ts) 先 `listTeamsAsync()` 读整份，再 `summarizeTeam` 出 22.9 KB 摘要，再对摘要 sha256 算 ETag。
- `/api/agent/running` 里的 `getCompletionNotificationSuppressedRpcSessionIds()` 走**同步**的 `listTeams()`（[lib/rpc-manager.ts:5175](file:///Volumes/syy2t/project/pi-web/lib/rpc-manager.ts#L5175)），只取 `role === "member"` 的 sessionId。

**合计每秒约 0.6 次整份读+解析**，而摘要实际只要成员 id 和卡片计数。

**修法**：缓存查询用的小投影，并同时校验主文件和重建日志。仅有写锁不足以证明 size+mtime 永远可靠；本轮使用 dev/inode/size/mtime/ctime 签名，文件替换和日志变化都会使缓存失效。

---

### P2-2 内容索引持久化是整份重写（S）

**实测**：4.9 MB / 29,315 条记录的索引，`JSON.stringify` **11.6 ms** + 写盘 **6.2 ms**（[lib/atomic-file.ts](file:///Volumes/syy2t/project/pi-web/lib/atomic-file.ts) 用 `flush: true`）。

**机制**：[lib/session-content-index.ts:444](file:///Volumes/syy2t/project/pi-web/lib/session-content-index.ts#L444) `writePrivateFileAtomicSync(indexPath(filePath), JSON.stringify(index))`。扫描本身是增量的（有断点续读），但**落盘是整份**。

**修法**：索引记录本来就带 `offset` + `length`（`:240`），读内容时按 offset 回文件读（`:478` 的 `readSync(fd, buffer, 0, record.length, record.offset)`）。可以考虑追加式落盘 + 定期压实，但收益要重新测——当前 6.2 ms 不算大。

---

### P2-3 `/api/sessions` 有 6 处调用不带 `?summary=1`（XS）

[hooks/useSessionNavigation.ts:81](file:///Volumes/syy2t/project/pi-web/hooks/useSessionNavigation.ts#L81) 和 `:315`、[hooks/useNotificationSessionNavigation.ts:36](file:///Volumes/syy2t/project/pi-web/hooks/useNotificationSessionNavigation.ts#L36)、[components/AppShell.tsx:851](file:///Volumes/syy2t/project/pi-web/components/AppShell.tsx#L851)、[components/SessionSidebar.tsx:1159](file:///Volumes/syy2t/project/pi-web/components/SessionSidebar.tsx#L1159) 和 `:1177`、[components/ChatInput.tsx:1759](file:///Volumes/syy2t/project/pi-web/components/ChatInput.tsx#L1759)。

`listAllSessions` 有 `SESSION_LIST_CACHE_TTL_MS = 30_000`（[lib/session-reader.ts:385](file:///Volumes/syy2t/project/pi-web/lib/session-reader.ts#L385)），所以不是每次都打穿。

**实测补充**：热态下 `/api/sessions` 31 ms、`?force=1` 24 ms、`?summary=1` 24 ms。单次差异不足以证明哪条更快，且 `force` 只使列表缓存失效，并不强制清空扫描断点。断点续读由代码与回归测试确认。当前热态没有明显瓶颈；本轮仅把按 ID 查找改为单条资料读取，保留完整字段。

---

### P2-4 `/api/servers` 每次请求重读 launch 配置（XS）

[lib/dev-server-config.ts:132](file:///Volumes/syy2t/project/pi-web/lib/dev-server-config.ts#L132) 的 `readLaunchConfigs()` 每个请求都调，无 mtime 缓存。

---

### P2-5 `publishDirectoryRevision` 每请求两次 stringify（S）

[app/api/sessions/route.ts:34-50](file:///Volumes/syy2t/project/pi-web/app/api/sessions/route.ts#L34-L50)：

```ts
function sessionFingerprint(session: SessionInfo | undefined): string {
  return JSON.stringify(session);
}
// …
const unchanged = latest
  && latest.sessions.length === sessions.length
  && latest.sessions.every((session, index) => sessionFingerprint(session) === sessionFingerprint(sessions[index]));
```

每个会话每次请求 stringify **两次**（新旧各一），而且 `globalThis.__piSessionDirectoryRevisions` 常驻 **4 份完整 `SessionInfo[]`**。

**修法**：指纹改成轻量字段拼接（id + version + 关键字段），或者只存指纹不存整份列表。

---

### P2-6 会话启动的 `services` 阶段占总耗时 90%+（M，第七轮）

第 7 节只把冷启动成本记成背景（"冷启动成本在 services 阶段"），没给修法。第七轮实测它是启动耗时的大头。

**生产日志**（`prod.log` 的 151 次 `RPC session startup`）：

| 阶段 | p50 | p90 | p99 | max | 合计 |
|---|---|---|---|---|---|
| total | 142 ms | 402 ms | 3051 ms | 4084 ms | 41.8 s |
| **services** | **122 ms** | **380 ms** | **3036 ms** | **4070 ms** | **38.4 s** |
| modelScope | 1.1 ms | 3.5 ms | 15.8 ms | 16.9 ms | 0.3 s |
| sessionCreate | 5.5 ms | 28.7 ms | 51.9 ms | 197 ms | 1.7 s |
| preferences | 0 ms | 0.5 ms | 2.0 ms | 9.9 ms | 0.0 s |

`services` 占总耗时 90% 以上；12/151 次超过 500 ms，其中 4 次超过 1.8 s。cwd 分布只有 3 个（qfang 112 次、test 27 次、pi-web 13 次），不是 cwd 过多导致的。

**离线实测**（直接调 SDK 的 `createAgentSessionServices()`，cwd=`/Volumes/syy2t/project/qfang`，真实 agentDir）：

```
[first]  732.5 ms      ← 进程内第一次
[second]  71.4 ms
[third]   47.1 ms
```

`node --cpu-prof` 的热点（总采样 1237 ms）：

```
189.5 ms  15.3%  read                   ← 同步读文件
131.9 ms  10.7%  compileSourceTextModule
130.4 ms  10.5%  readFileUtf8
 92.3 ms   7.5%  normalizeAliases @ jiti.cjs
 31.1 ms   2.5%  internalModuleStat
```

几乎全是模块加载/编译，不是业务逻辑。两个具体可动点：

- **jiti 的磁盘缓存没生效**：SDK `dist/core/extensions/loader.js:514` 建 jiti 时传 `moduleCache: false`（内存缓存关掉），`fsCache` 默认开，但缓存目录的解析规则是"从 `jiti-loader.js` 往上找 `../node_modules`"——那个位置不存在，于是落到 `$TMPDIR/jiti`。实测 `/tmp/jiti` 与 `~/.pi/agent/npm/node_modules/.cache/jiti` 都不存在，也就是每次进程重启都要重新编译一遍扩展源码。

  > 第八轮复核：上述“缓存不存在”的判断已被独立进程探针推翻。本机实际缓存是 `$TMPDIR/jiti`（`/var/folders/.../T/jiti`），不是固定 `/tmp/jiti`。对仓库和已部署 SDK 所用 jiti 依赖，各自两次独立进程测量均得到冷转换 1 次、热转换 0 次；详见第 11 节。这不能证明真实扩展链全部命中，但足以否定“默认磁盘缓存未生效”的笼统结论。
- **扩展模块缓存只留最近 8 个 cwd**（`scripts/patch-pi-sdk-extension-cache.mjs`）。生产目前只有 3 个 cwd，所以这条现在不是瓶颈；cwd 一多就会反复冷启动。

**修法**（按性价比）：① 给 jiti 指定一个落在 `~/.pi/agent` 下的固定缓存目录，让扩展编译结果跨进程复用；② 启动时对最常用的 1-2 个 cwd 做预热——注意 AGENTS.md 禁止的是"复用 services 对象"和"在一次性预热里跑扩展工厂"，预编译模块缓存不在此列，但落地前要复核；③ `readModelsConfigSnapshot()` 在 [lib/rpc-manager.ts:5381](file:///Volumes/syy2t/project/pi-web/lib/rpc-manager.ts#L5381) 和 `:5499` 各调一次，中间夹着整个 services 创建，两次都走 `proper-lockfile` 跨进程锁，看能否合并。

**验证**：同一 cwd 连续重启进程各测一次；`--cpu-prof` 对比 `compileSourceTextModule` / `readFileUtf8` 的占比。

---

### P2-6 的连带结论：P0-1 与启动尾延迟（第七轮）

生产进程（PID 81025，已跑 2h44m）现状：

```
Physical footprint:         2.0G
Physical footprint (peak):  3.6G
App-Specific Tag 16 (V8 堆): 330.6M resident + 1.9G swapped
Writable regions swapped_out: 2.4G (52%)
```

工作树里 **P0-2 已实现**（[lib/rpc-manager.ts:356](file:///Volumes/syy2t/project/pi-web/lib/rpc-manager.ts#L356) `MAX_RETAINED_SESSION_BYTES = 256 MiB`，`:4513` `evictExcessIdleSessions()`），**P0-1 仍未落地**——`planForkCut` / `forkPlanFor` / `scanForkSource` 只在 fork 路径用，wrapper 启动路径没有。

这两件事是连着的：堆涨到 3.6G → 系统换出 2.4G → 每次访问堆都要缺页换入 → 启动尾延迟被放大。上面那 12 次 >500 ms 的启动大概率就是这个原因（中位 142 ms 的会话走缓存路径）。所以 P0-1 落地后，启动尾延迟应该会跟着降，不只是省内存。

进程没配任何 node 参数（`ps` 看到的是裸 `node bin/pi-web.js`，`scripts/macos-service.sh` 里没有 `NODE_OPTIONS`，V8 堆上限是默认的 4288 MB）。**不建议先动这个**：在 P0-1 落地前调堆上限或 GC 参数，很可能把"换页慢"换成"OOM 崩溃"。等 P0-1 把单会话压到十几 MB 之后，再用 `vmmap` 实测前后对比。

---

## 5. P3：加固

### P3-1 服务端不支持 brotli（XS）

客户端发 `Accept-Encoding: br,gzip` 时服务端仍回 gzip。实测 `page` chunk 原文 1,771,385 字节 → gzip 487,470 字节；brotli 通常还能再省 15–20%。

改在 [bin/pi-web.js](file:///Volumes/syy2t/project/pi-web/bin/pi-web.js) 那层。静态 chunk 已经有 `Cache-Control: public, max-age=31536000, immutable`。

### P3-2 polyfills 39K gz（XS）

由 `browserslist` 驱动（chrome/edge/firefox 111、safari 16.2、ios_saf 16.2）。收紧目标浏览器可直接减。

### P3-3 `public/*.test.mjs` 被当静态资源发布（XS）

`public/sse-broker.test.mjs`（28.5 KB）、`public/sw.test.mjs`（10.1 KB）在 `public/` 下，会被原样发布。移出 `public/` 即可。

### P3-4 终端 backlog 是 O(n) 字符串拼接（XS）

[lib/terminal-manager.ts:140](file:///Volumes/syy2t/project/pi-web/lib/terminal-manager.ts#L140)：

```ts
record.backlog = (record.backlog + data).slice(-MAX_BACKLOG);   // MAX_BACKLOG = 128 KB
```

每来一块输出就新建一个接近 128 KB 的字符串再切一遍。终端刷屏时每秒几十上百块，等于每秒十几 MB 的临时分配。改成块级环形缓冲就是 O(1)。

**注意**：backlog 只在重放路径用（`:199-204`），且已有 `MAX_BACKLOG` 上限、`scheduleCleanup` 清理，所以只影响开终端时的分配速率。

### P3-5 `/api/sessions` 首次调用 1.5 s（XS）

用户标签页首次加载时观测到单次 1481 ms。但热态下 31 ms、`?force=1` 24 ms——**扫描不慢，慢的是新进程第一次进这条路由**的模块编译 + SDK import。

[instrumentation-node.ts](file:///Volumes/syy2t/project/pi-web/instrumentation-node.ts) 已经用不 await 的动态 import 预热了，但第一条请求抢在预热完成前到达时仍会等。

---

### P3-6 128MB 请求体缓冲（XS）

**机制**：[next.config.ts](file:///Volumes/syy2t/project/pi-web/next.config.ts) 的 `experimental.proxyClientMaxBodySize: "128mb"`——有 [proxy.ts](file:///Volumes/syy2t/project/pi-web/proxy.ts) 时 Next 会缓冲请求体，上限就是 128MB。上传路由允许 100MB（[lib/file-upload-client.ts:33](file:///Volumes/syy2t/project/pi-web/lib/file-upload-client.ts#L33) 的 `MAX_UPLOAD_TOTAL_BYTES`，服务端同值在 `app/api/files/[...path]/route.ts:60`），所以**一次大上传 ≈ 100MB 缓冲**。

**判断**：这是上限不是每请求成本，只在上传时出现。但进程已经 2.3G 物理占用（P0-2），再叠 100MB 缓冲会推高峰值。改小上限或改流式转发都要先确认上传体验，**不建议单独动**，等 P0-1 / P0-2 落地后复测峰值再定。

---

## 6. 执行批次

| 批次 | 内容 | 理由 |
|---|---|---|
| 1 | P1-1（Prism 2 行）、P3-3、P3-1 | 改动极小、风险极低，先拿确定的收益 |
| 2 | P0-1 + P0-2（一对）、P2-1 | 内存是用户可感知的那一项；P0-1 必须连 P0-2 一起，否则只压单个不压总量 |
| 3 | P0-3（扩展侧）、P1-5、P2-5 | P0-3 要改外部包，单独排期 |
| 4 | P1-2 / P1-3 / P1-4 / P1-6（懒加载四件套） | 前三项合计约 200K gz、加上 P1-6 约 360K gz，但要改 `AppShell` 导入结构，**必须跑 e2e**（终端标签、`@` 提及、文件面板） |
| 5 | P2-2、P2-3、P2-4、P3-2、P3-4、P3-5、P3-6 | 收益小或需重新测量 |
| 6 | P1-7、P1-8、P1-9、P1-10、P2-6（第七轮新增） | P1-7 改 `AppShell` 导入结构，**必须跑 e2e**（文件面板、`@` 提及）；P1-8/P1-9/P1-10 是一行级改动，P2-6 要先单独测 jiti 缓存目录，别和 P0-1 混在一批 |

**验证口径**：
- 产物类（P1-*、P3-1/2/3）：重新构建后对 `.next/static/chunks` 重跑 gzip 统计 + 字符串探针。
- 第七轮新增（P1-7…P1-10、P2-6）：首屏 HTML 引用清单 + 字符串探针；`services` 阶段用 `--cpu-prof` 对比模块加载占比。
- 内存类（P0-*）：`vmmap --summary` 前后对比 + `sample` 确认没有新热点。
- 服务端类（P2-*）：浏览器内 `fetch` 探针计时 + resource timing。
- 回归：`npm run test:e2e`（按 AGENTS.md 在 syynas 上跑）。

---

## 7. 已核实良好（不要再跟进）

以下都查过且**已经是对的**，列出来避免重复排查：

**服务端缓存与上限**
- 会话内容索引 LRU：32 份 / 100,000 条双上限；永久删除时 `deleteSessionContentIndex` 清盘，孤儿索引每 30 分钟清一次。
- `SM_CACHE_LIMITS`：6 份 / 32 MB / **>16 MB 的文件永不缓存**。
- browse snapshot 4 份 / 32 MB；session view cache 8 份 / 32 MB；outlines 32；session artifacts 32。
- `usePolledJson`：32 条上限，带 seq 拒绝过期响应，返回值引用稳定。
- workspace git 缓存 24 份 / 15 s TTL。
- [lib/session-list-scanner.ts](file:///Volumes/syy2t/project/pi-web/lib/session-list-scanner.ts) 有持久化断点续读（`pi-web-session-index.json`）、`MAX_CONCURRENT_SCANS = 10`；`invalidateSessionListCache()` 只涨代数、**不清断点**（实测 `?force=1` 24 ms 证实）。

**读取路径**
- `/context` 在**没有存活 wrapper 时已经走索引按 offset 只读当前页**（[app/api/sessions/[id]/context/route.ts](file:///Volumes/syy2t/project/pi-web/app/api/sessions/[id]/context/route.ts) 的 `readIndexedContextPage`），不解析全文件。P0-1 要补的只是"wrapper 存活时"这条。

**客户端**
- `VISIBLE_PAGE_SIZE = 50`、`SESSION_CONTEXT_PAGE_SIZE = 50`、`JUMP_PAGE_SIZE = 200`。
- 回合拆分按原消息缓存在 `WeakMap`（[lib/turn-views.ts](file:///Volumes/syy2t/project/pi-web/lib/turn-views.ts)，issue #1005）。
- `t()` 是平铺对象查表（[lib/i18n/format.ts:32](file:///Volumes/syy2t/project/pi-web/lib/i18n/format.ts#L32)）。
- Prism 按语言加载（[lib/prism-languages.ts](file:///Volumes/syy2t/project/pi-web/lib/prism-languages.ts) + [lib/highlight-queue.ts](file:///Volumes/syy2t/project/pi-web/lib/highlight-queue.ts)）。
- `ChatMinimap.measureNodes` 前沿节流，且流式期间跳过。
- `instrumentation-node.ts` 的启动工作是**不 await 的动态 import**。
- **大会话滚动不卡**（第五轮补测）：21,796 条消息的会话只渲染 **18 条消息、2,318 个 DOM 节点**；24 步滚动加强制回流合计 **0 ms**。渲染窗口与离屏跳过都在起作用。

**轮询（原先担心重复挂载，实际已去重）**
- [components/ChatWindow.tsx:1146-1148](file:///Volumes/syy2t/project/pi-web/components/ChatWindow.tsx#L1146-L1148) 先挂，`DevServersShelf.tsx:204-206` 和 `WorkspaceHud.tsx:189-191` 传 `sharedX ? null : cwd`——共享的在跑时本地那个拿 `null`，**不会重复请求**。
- 而且三个 hook 都**空闲退避到 30 s**：`useDevServers` 4 s/1 s、`useScheduledTasks` 5 s、`useBackgroundCommands` 6 s/2 s，没有活动项时一律 30 s。

**主线程与线程（实测空闲）**
- 用户标签页空闲 20 s 采样：**long task 0 个**，帧间隔中位 6 ms、p95 7 ms、最大 15 ms，无一帧超 50 ms。DOM 1423 节点，JS 堆 49 MB。
- 服务端主线程 4 s 采样 3072 样本：**2984（97%）在 `kevent` 等事件**；剩余是 HTTP 读取 → 微任务 → `fs::ReadFileUtf8` → UTF-8 解码。
- 22 个线程构成：1 主 + 1 DelayedTaskSchedulerWorker + 1 SignalInspector + 4 V8Worker + 4 libuv-worker + **10 tokio-rt-worker**。那 10 个全在 `next-swc.darwin-arm64.node`（96 MB）里，是 Next.js 的 SWC Rust 线程池，采样期间**全部 parked**，不烧 CPU。线程栈总共才 288 KB 常驻。
- 曾观测到一次 99.0% CPU，是**瞬态**（正好在浏览器里打开 18,004 条消息的会话并滚动）；连续三次采样为 2.6% / 1.6% / 2.4%。

**其他**
- 终端 backlog 已有 `MAX_BACKLOG = 128 KB` 上限和清理定时器（含从未连上的终端）。
- MCP 只配了 1 个 server（`magpie`），不存在 `mcp.json`。
- `~/.pi/agent/state/workspace-history`（301 MB）**与 pi-web 无关**——代码里 grep `state/` 无引用。
- 打开的 `.jsonl` 文件数为 **0**，FD 总数 85，都正常。

**资源与清理（第五轮）**
- Observer 全部有清理：18 个 `ResizeObserver`、4 个 `MutationObserver`、4 个 `IntersectionObserver`，逐文件查过，**没有一个漏 `disconnect()`**。
- 监听器不泄漏：`addEventListener` 213 / `removeEventListener` 191，`setInterval` 23 / `clearInterval` 27。差值是 window/document 级与模块级监听，不是泄漏。
- 草稿存储是定时 flush（[lib/draft-store.ts:133](file:///Volumes/syy2t/project/pi-web/lib/draft-store.ts#L133) 的 `STORE_INTERVAL_MS`），不是每键写入。
- 搜索与文件索引都有上限：file-index `MAX_FILES 5000` / 深度 8 / 缓存 20；session-search `MAX_FILES 500` / `MAX_RESULTS 30` / 单文件 16MB / 单行 1MB。
- [app/globals.css:308](file:///Volumes/syy2t/project/pi-web/app/globals.css#L308) 的 `url("mask.svg")` 是 `@supports` 的语法探针，不发请求（`public/mask.svg` 不存在也无所谓）。
- "Terminal Drawing" 的 `@font-face` 只用 `local()`，不下载字体。
- `next/font/google` 的 Noto_Sans_Mono 是构建期自托管（6 个 woff2 子集），无运行时外部请求。
- `images: { unoptimized: true }` 已关图片优化器，避开 sharp/libheif。
- SSE 连接速率：7.5 小时 282 次 connected ≈ **38 次/小时**，372 个独立 traceId。没查出具体问题，留作观察。

**SSE 与事件流（第六轮）**
- 背压已实现（[lib/agent-event-stream.ts](file:///Volumes/syy2t/project/pi-web/lib/agent-event-stream.ts)）：高水位 512 KB 开始丢可重建事件（`*_delta`、`tool_execution_update`、`bash_output`），16 MB 直接断流让客户端重连再快照。工具更新 150 ms 合并窗口。注释里记了 issue #923：之前一个 24 MB 命令 + 客户端停止读取 = 22.7 MB 堆在队列里等 GC。
- SharedWorker 持有长连接（[lib/sse-broker-client.ts](file:///Volumes/syy2t/project/pi-web/lib/sse-broker-client.ts) + `public/sse-broker.js`），连接数与窗口数解耦；不支持 SharedWorker 时回退页面直连。
- 流注册表用 `Symbol.for` + `globalThis` 跨模块图共享（instrumentation 与路由处理器是不同模块图），SIGINT/SIGTERM 时统一关闭，避免 `server.close()` 等不到连接结束。
- 文件流式传输有背压（[app/api/files/[...path]/route.ts:375](file:///Volumes/syy2t/project/pi-web/app/api/files/[...path]/route.ts#L375)）：`desiredSize <= 0` 时暂停读取，客户端慢不会让文件堆在内存；range 请求也走同一条流。
- Service Worker 静态资源 cache-first，版本化缓存名（`pi-web-static-<version>`，版本号从 SW 脚本 URL 的 `?v=` 取），导航与资源超时均 8 s；precache 只有 offline.html 和图标。
- models 缓存 32 条上限 + TTL（[lib/models-cache.ts](file:///Volumes/syy2t/project/pi-web/lib/models-cache.ts)），按 cwd 分键，`scope=all` 单独一条。
- 组件里的 `setInterval` 全部是条件式的：MessageView 300 ms tps 只在 `isStreaming` 时跑；ChatWindow / AskInputFlyout 1 s 倒计时只在 `expiresAt` 存在时跑；DevServersShelf 1 s 只在有启用项时跑；MessageStash 5 s 只在面板打开且页面可见时跑；DebugPanel 只在可见时轮询；AgentSessionPanel 只在有运行中会话且可见时轮询。

---

## 8. 未验证 / 待补

- **流式渲染的帧率仍未测。** 滚动这一项第五轮已补测（见第 7 节）：21,796 条消息的会话只渲染 18 条消息、2,318 个 DOM 节点，24 步滚动加强制回流 0 ms。流式帧率需要真实的流式输出，没法离线构造。
- **P0-1 的 15 MB 是等比例折算，不是实测。** 折算依据是"窗口占全文件 3.2%"，实际堆占用与字节数不是严格线性（对象头、字符串去重）。落地后要实测。
- **P1-4 语言包按需加载的实际收益没估。** 两份源文件合计 257 KB，但打进 chunk 后压缩率不同，实际省多少要构建后才知道。
- **`~/.pi/agent` 磁盘占用**：共 3.1 G——`sessions/` 2.3 G、`git/github.com` 347 M（pi 包管理器克隆的仓库）、`state/workspace-history` 301 M（pi 自己的）、`npm/` 151 M、内容索引 43 M、`fff/` 11 M、`trash/` 9.4 M。这不是 pi-web 的问题，但 sessions 那 2.3 G 里有多少是 P0-1 提到的内联 base64 图片，没单独统计。

## 9. 实施复核与当前执行结果

本节按最新方案复核。前文的生产数据是旧部署基线，不代表修改后产物。本轮不修改正式服务或真实会话文件。

| 编号 | 当前处理 | 可行性与边界 |
|---|---|---|
| P0-1 | 暂未裁剪 SDK 条目 | 方向可行；须建立磁盘冷区/内存热区边界，不能直接复用 fork 的复制截断 |
| P0-2 | 已实现 | 存活会话文件总量预算 256 MiB，注册新 wrapper 时按 LRU 回收可回收空闲项；保留 6 份上限及运行/租约/待移回保护。不是进程硬内存上限 |
| P0-3 | 未修改外部扩展 | 根因在 pi-shadow-mind 事件落盘策略，需在该扩展仓库独立修复及发布，不能在 pi-web 保存入口丢弃扩展记录 |
| P1-1 | 已实现 | FileViewer 改用两个 ESM 主题深路径，不再引用 CJS 主题集合 |
| P1-2 | 已实现 | 引擎与 CSS 动态加载，覆盖行内/块公式、math 围栏及规范化后的转义公式；加载后冻结块刷新一次 |
| P1-3 | 已实现 | 终端组件动态加载，首次打开和刷新恢复走真实 PTY 验证 |
| P1-4 | 已按用户要求实现 | 当前只启用中文；英文源文件仅保留作词条完整性参考 |
| P1-5 | 已实现 | 设置、调试动态加载；设置图标独立，调试错误边界随模块加载 |
| P1-6 | 已实现 | rehype-raw 动态加载；实体由 Markdown 处理，无需额外解析器。加载前后均保留 sanitize 过滤 |
| P2-1 | 已实现 | 同步通知名单缓存小投影，异步团队摘要缓存 payload/ETag；主文件与恢复日志均按 dev/inode/size/mtime/ctime 校验 |
| P2-2 | 已实现局部优化 | 保持格式 5，每 256 条分批序列化，异步写入及 sync，发布前复核源版本与构建身份。仍是完整快照，未引入追加/压实格式 |
| P2-3 | 已优化单条查询 | 6 个跳转/资料补全调用使用 `?id=`；会话引用菜单仍需完整目录，不机械改为可能缺字段的 summary |
| P2-4 | 已实现 | 缓存两份 launch 文件解析结果，识别替换、删除、创建，返回独立副本 |
| P2-5 | 已实现 | 每个新目录版本保存行指纹，后续比较复用，保留最多 4 份版本契约 |
| P3-1 | 未修改 launcher | launcher 只启动 Next 子进程，没有 HTTP 响应处理边界。Brotli 应在反向代理/CDN 或独立静态传输层做，不能作为几行 launcher 修复 |
| P3-2 | 保留兼容范围 | nomodule polyfills 出现在 HTML 不等于现代浏览器下载；不能把 39K 一律算实际首屏流量，也不擅自缩小支持范围 |
| P3-3 | 已实现 | 测试移至 `lib/service-worker.test.mjs` 与 `lib/sse-broker-worker.test.mjs`，public 仅保留运行脚本 |
| P3-4 | 已实现 | 终端回放改块队列，保留 128 Ki code unit 截尾及 offset 契约，仅重放时拼接；兼容热更新前字符串记录 |
| P3-5 | 未新增预热副作用 | 单次耗时不能区分模块导入、扫描与并发。保留现有异步预热，先按 request_diagnostic 分阶段定位 |
| P3-6 | 保留上传契约 | 直接缩小请求上限会截断现有 100 MB 上传能力，按原方案暂不单独改 |

### P0-1 后续落地约束

可以在每次压缩完成后推进内存热区：最新 compaction 摘要、firstKeptEntryId 起的保留段及后续记录。磁盘冷区保留完整历史，文件字节不改。可靠实现必须覆盖：

1. 使用 SDK 支持的存储适配层或在 SDK 源码增加接口，禁止直接修改私有 fileEntries/byId。
2. 追加仍指向原叶子；迁移/重写以磁盘完整记录为源，不能将热区写回原文件。
3. 新鲜度检查按完整文件版本与冷热区映射核对，不能忽略旧记录或放松 409 保护。
4. 历史分页、旧分支切换、统计、fork 及扩展 getEntries/getBranch 行为明确分层；读写与压缩切换串行。
5. 每次压缩后清理旧引用，验证连续压缩后的堆占用、旧分支可读、重启一致、外部写入冲突及原文件哈希不变。

### 已运行验证

- 统一相关回归 334 项：327 通过、7 项原有跳过，0 失败。包含容量预算/摘要缓存、HTML 安全过滤、终端回放及移位后的 worker 测试。
- `tsc --noEmit --incremental false` 通过；新增模块 ESLint 与 `git diff --check` 通过。
- syynas 独立目录 `E:/project/pi-web-perf-KSVLTi` 的 Chrome 开发模式回归通过：普通首屏不下载可选模块、空闲轮询退避、单会话查询、设置、调试、终端、公式/原样 HTML 及页面刷新恢复。同步包核对 SHA-256。
- Windows 构建出现 SSH 返回后进程继续运行、锁和目录 EPERM；已核对并仅终止独立目录的构建。改在 syynas 的 pi-web-linux 容器、独立 `/tmp/pi-web-perf-KSVLTi` 构建成功（2 分 23 秒）。Next 16.4.6 / SDK 1.7.0 与源码依赖一致。本机开发检出没有执行 next build。
- 生产首屏静态依赖检查通过（`E2E_SERVER_MODE=start node e2e/performance-loading.mjs --assets-only`）：排除 nomodule 后，JS 574,125 bytes gzip、CSS 39,824 bytes gzip，共约 600 KiB；7 个首屏脚本，没有 KaTeX/终端/设置/调试实现标记。是逐资源重压估算，不与旧 HTML 全引用清单直接计算降幅。
- 生产浏览器交互回归通过：补齐 Linux Chromium 系统库后，设置/调试/终端首次加载、公式与 HTML、刷新恢复及文件提及均通过，浏览器无页面异常。按 URL 去重后的浏览器首屏 JS 重压结果同样为 574,125 bytes。
- 未对真实生产 PID 做内存或耗时前后对比；上述产物检查也不是旧部署在同一浏览器条件下的 A/B，不能宣称已省具体堆 MB、毫秒或精确首屏百分比。

参考：Next.js 官方 [Lazy Loading](https://nextjs.org/docs/app/guides/lazy-loading)、[Supported Browsers / Polyfills](https://nextjs.org/docs/architecture/supported-browsers)，Node.js 22 [文件异步写入](https://nodejs.org/docs/latest-v22.x/api/fs.html#filehandlewritefiledata-options)。

### 第六轮验证临时产物（保留，等待用户决定是否清理）

| 位置 | 用途 |
|---|---|
| 本机 `/tmp/pi-web-perf-KSVLTi/` | 源码和增量传输包 |
| 本机 `.pi/launch.json` 的 `perf-transfer` 条目 | 临时 HTTP 传输服务声明，服务已停止 |
| syynas `E:/project/pi-web-perf-KSVLTi/` | 独立 Windows 源码、真实 node_modules 副本、构建/测试产物和上传暂存文件 |
| syynas `C:/Users/syy/AppData/Local/Temp/pi-web-performance-e2e-*` 中本轮生成的目录 | 临时会话、PTY 工作目录、服务日志和失败截图；不包含先前其他任务的同名前缀目录 |
| pi-web-linux 容器 `/tmp/pi-web-perf-KSVLTi/`、`/tmp/pi-web-perf-source-KSVLTi.tgz`、`/tmp/pi-web-perf-updates-KSVLTi.tgz` | 独立 Linux 构建和同步包 |
| pi-web-linux 容器 `/tmp/pi-web-perf-legacy-public-KSVLTi/` | 保留基础传输包里原 public 测试文件的副本，防止它们影响生产静态资源检查 |
| pi-web-linux 容器 `/tmp/pi-web-performance-e2e-*` 中本轮生成的目录 | 生产静态资源/浏览器验证的临时会话和日志 |

Playwright 浏览器和系统库属于测试环境依赖，不混入清理目录。未删除上述临时产物，也未改真实会话文件。

---

## 10. 第七轮补充排查（2026-12-08，基于当前工作树）

对象是第 9 节实现之后的工作树，不是已部署产物。方法：本机 `npm run build`（57 秒，退出码 0）后对 `.next/static` 做逐资源 gzip 统计与字符串探针；`node --cpu-prof` 采 `createAgentSessionServices()`；聚合 `prod.log` 的 151 次 `RPC session startup`；`vmmap --summary` 看生产进程现状。未跑 `npm test`、e2e、浏览器 profiler，未改源码。

### 10.1 新基线

首屏 HTML 引用的 13 个资源合计 **685K gz**：

```
 338K  app/page-809dbb8f021b754b.js        ← 应用本体（1154K raw）
  86K  9363-8536b7ec3b087674.js            ← js-yaml 全量 loader + ansi_up + gfm/micromark（284K raw）
  65K  3794-de8718559825292f.js
  62K  4bd1b696-8cd12253b448cc13.js
  38K  polyfills-42372ed130431b0a.js       ← nomodule，现代浏览器不下载
  31K  media/ec14413c594b3356-s.p.woff2    ← latin 子集
  25K  css/cb616a278f4c746a.css            ← 含 xterm CSS（93 处）
  18K  media/7deddc85b7ffd1dc-s.p.woff2    ← cyrillic 子集
  10K  css/93c8b43a5c7c3dca.css            ← settings.css + 8 条 @font-face
   4K  css/bae8c0af58610ce7.css
   4K  webpack / 3K layout / 0K main-app
```

**与第 9 节的 600 KiB 不矛盾**：那条是 `e2e/performance-loading.mjs --assets-only` 的逐资源重压估算，排除 nomodule polyfills、按浏览器实际请求去重；这里是 HTML 全引用清单的压缩合计，含 38K polyfills。两个口径不能直接相减。

**P1 批次确认生效**：首屏 page chunk 从旧基线 476K 降到 338K；katex、xterm、parse5、rehype-raw、英文语言包的字符串探针在首屏全部为 0。

### 10.2 本轮复核过、确认没问题的

- 懒加载三件套：`.next/react-loadable-manifest.json` 里只有 DebugPanel / SettingsPanel / TerminalPanel。
- `/api/sessions` 已支持 `?since=` 增量（[app/api/sessions/route.ts:81](file:///Volumes/syy2t/project/pi-web/app/api/sessions/route.ts#L81)），`publishDirectoryRevision` 存 `fingerprints[]`、最多 4 份版本。
- teams 缓存生效（[lib/teams.ts:299](file:///Volumes/syy2t/project/pi-web/lib/teams.ts#L299) `memberSessionCache`、`:350` `teamSummaryCache`，都带签名校验与 32 条上限）。
- 会话列表扫描有断点续读；内容索引 46 MB / 55 个文件，格式 5。
- Service Worker precache 只有 offline.html + 3 个图标。
- `/api/agent/running` 的 `readSessionReceipts()` 有 inode+mtime+size 缓存。

### 10.3 第七轮临时产物（已清理）

用户确认后已删除，本方案文档保留：

| 位置 | 用途 | 状态 |
|---|---|---|
| 本机 `.next/` | `npm run build` 的构建产物（1.8 GB） | 已删除。跑之前里面只有 `dev/`，dev 当时没在运行；下次 `npm run dev` 会重新生成 |
| 本机 `/tmp/piweb-perf/` | 本轮测量脚本与 `--cpu-prof` 输出（412 KB）：`measure-services.mjs`、`profile-services.mjs`、`md-bench.mjs`、`extract.mjs`、`firstpaint.mjs`、`who.mjs`、`probe.mjs`、`prof/*.cpuprofile` | 已删除 |

第 9 节「第六轮验证临时产物」列的那些不在本次清理范围，仍在原处。

仓库源码未改动：`git status` 里的 M 都是第 9 节那批已实现的改动。

## 11. 第八轮实施与缓存复核

本轮按用户确认执行 P1-7～P1-10，并为 P2-6 补充可复现缓存探针和启动分段计时。

- 四个查看器已改为 AppShell 模块级 dynamic()，保留原挂载条件、props 与文件标签状态。
- 设置与 xterm CSS 随对应面板加载；sidebar-menu.css 与顶栏图标必需的两条共享规则仍为全局样式。
- Noto Sans Mono 仅预载 latin，其他子集依旧可按 unicode-range 按需加载，不缩小文本字符支持。
- 保留 js-yaml.load 的解析语义；没有把解析事件流 parseEvents 当作对象解析的替代实现。
- 保留两次模型配置配对快照及 generation 复核，新增 servicesConfigBefore / servicesSdk / servicesConfigAfter 三段耗时。

### 缓存命中证据

新增 `node scripts/measure-extension-cache.mjs`，支持 `--loader <SDK loader.js 绝对路径>`。探针只加载带 enum 的 TypeScript 夹具，不执行真实扩展或创建会话。两个独立子进程使用同一个夹具与实际 jiti 默认缓存位置，并直接计数 transform 调用。

| 对象 | 冷进程转换次数 / 耗时 | 第二独立进程转换次数 / 耗时 | 实际 fsCache |
|---|---|---|---|
| 当前仓库 SDK 依赖 | 1 / 71.49 ms | 0 / 1.14 ms | `/var/folders/s9/7f1g3zz16t37m2g_30jyvc8h0000gn/T/jiti` |
| 已部署 merge.10 SDK 依赖 | 1 / 143.69 ms | 0 / 1.34 ms | 同上 |

因此没有强制设置 JITI_FS_CACHE，也没有预热/共享 services。这里证明的是同一环境下默认转换缓存可跨进程复用，尚未统计真实扩展链全部文件的命中率，夹具耗时也不能外推为整个 services 的收益。

### 验证状态

- 直接相关测试 121 项：119 通过、2 项原有跳过、0 失败；包含真实 runtime 创建时的新增分段计时、模型配置并发保护、文件查看和终端行为。
- 类型检查 `tsc --noEmit --incremental false` 通过；相关 ESLint 无错误（既有未使用项等 warning 保留），`git diff --check` 通过。
- Linux 独立生产构建通过。首屏静态检查通过：JS 534,830 bytes gzip、CSS 32,713 bytes gzip，合计约 554 KiB；前次同口径为 574,125 + 39,824 bytes，减少约 45 KiB。首屏只预载 1 份 latin 字体；未发现查看器/YAML 完整 loader 的专有标记，设置与 xterm 专用 CSS 不在首屏样式中。
- Windows Chrome 桌面及 390px 移动端开发回归通过；Linux Chromium 生产桌面/移动回归最终通过，覆盖首次打开设置和终端、专用样式、公式/HTML、刷新恢复、文件提及及返回输入框。生产浏览器去重 JS 重压值同样为 534,830 bytes。中途修正了检查通用类名及等待透明遮罩 hidden 两处用例问题，没有为测试修改产品交互。本机未执行 next build。

本轮新增临时产物：本机 `/tmp/pi-web-perf-KSVLTi/round8.tgz` 与 `/tmp/pi-web-perf-KSVLTi/round8-styles.tgz`、`$TMPDIR/pi-web-jiti-cache-MgLQpb/`、`$TMPDIR/pi-web-jiti-cache-gto7Wh/`；syynas 对应传输包和 `C:/Users/syy/AppData/Local/Temp/pi-web-performance-e2e-JSiNwN/`；Linux 容器 `/tmp/pi-web-perf-round8-KSVLTi.tgz`、`/tmp/pi-web-perf-round8-styles-KSVLTi.tgz` 及本轮 `/tmp/pi-web-performance-e2e-*` 日志目录。独立构建目录沿用第六轮，临时产物保留待用户决定清理。

## 12. 审查修复：信任弹窗不能依赖设置样式

- 发现成立。新增冷打开用例先在修复前的生产产物复现：顶栏直接打开弹窗后，遮罩的 computed position 为 `static`，断言 `fixed` 失败。
- 将完整 `.project-trust-*` 规则移到 `app/project-trust.css`，由根布局直接加载；竖屏和横屏 iOS standalone 安全区回退规则一并迁移。`settings.css` 继续延迟加载，只移除对信任弹窗样式的所有权。
- 回归使用临时未信任项目，读取含 50 个禁用服务器的 `.pi/mcp.json`。桌面和 390px 移动端都在打开设置之前点击顶栏信任入口，检查 fixed 遮罩、1100 层级、正文滚动和按钮位于视口内，并实际点击取消；不执行信任、不运行这些服务器。
- 相关信任状态/焦点/布局用例 7 项通过；信任路由、信任存储、弹窗堆叠及设置用例 71 项中 69 通过、2 项原有跳过。类型检查、相关 ESLint 和 `git diff --check` 通过。
- Linux 独立生产构建、生产桌面/移动浏览器回归，以及 Windows Chrome 开发桌面/移动回归最终均通过。开发回归中曾因脚本体积采集器读取重定向正文而失败，已修正采集器跳过 3xx 无正文响应后复验通过。
- 新增临时产物：本机及 syynas 独立目录中的 `trust-style-fix.tgz`、容器 `/tmp/pi-web-perf-trust-style-fix-KSVLTi.tgz`、本轮浏览器临时会话/日志及复现截图（生产复现 `/tmp/pi-web-performance-e2e-rnWbmU/`，生产通过记录 `/tmp/pi-web-performance-e2e-noQSfW/`，开发通过记录 `C:/Users/syy/AppData/Local/Temp/pi-web-performance-e2e-2Lkd6h/`）。沿用原独立验证目录，未清理临时产物，未修改正式服务或真实信任设置。


## 13. 最终实施与验收

本轮继续完成此前明确未完成的大文件运行时内存、Shadow 空操作记录、Brotli 和上传峰值优化。改动仍在工作树与独立扩展源码中，未推送、发布、部署或触发 GitHub Actions；正式进程的部署后指标尚未测量。

### 全部条目的处理结果

| 条目 | 当前处理 |
|---|---|
| P0-1 | 已实现版本受检的 SDK 条目存储适配器。保留完整目录，压缩后的有效上下文保热，其余正文按原 JSONL 偏移读取，不删除历史。 |
| P0-2 | 已实现存活 wrapper 的容量估算与空闲淘汰预算；冷存储按保留量估算。运行、等待用户、子代理、租约及仅待移回的队列不强制回收。 |
| P0-3 | 扩展源码已修复，191 项测试通过。`heartbeat-skipped` / `final-response-skipped` 仅保留在最多 20 条的内存诊断中，真实事件仍落盘；尚未发布或替换已安装扩展。 |
| P1-1～P1-6 | 已实现精确 Prism 主题导入、公式/HTML 解析与样式按需加载、终端与设置/调试面板延迟加载、生产仅中文。 |
| P1-7～P1-10 | 已实现查看器延迟加载、设置与 xterm 专用样式随面板加载、仅 latin 字体预载。信任弹窗和 iOS standalone 公共规则由根布局直接加载。 |
| P2-1 | 已实现团队摘要投影、异步读盘与成员会话元信息缓存，编辑所需字段保留。 |
| P2-2 | 已实现异步原子索引快照及批量合并，缓存落盘不再阻塞每次读取。 |
| P2-3 | 六处单会话补查改用 `?id=`，需要完整引用目录的调用保留完整字段。 |
| P2-4 | 已实现 launch 配置缓存，识别变更、替换、删除与创建。 |
| P2-5 | 已实现目录版本行指纹复用，保留原版本差异契约。 |
| P2-6 | 已增加启动分段计时并验证 jiti 默认转换缓存跨进程命中；不强设缓存目录、不共享可变 services。 |
| P3-1 | 已实现构建时 Brotli 副本与原生 HTTP 静态传输，真实编码/类型/缓存/HEAD/304/Range 验证通过。 |
| P3-2 | 核实后保留浏览器支持范围；实际现代 Chromium 没有请求 nomodule polyfills，不把 HTML 引用字节当下载收益。 |
| P3-3 | public 中测试已移至 lib，发布静态目录不再携带测试源码。 |
| P3-4 | 已实现有界块队列终端回放，保留 UTF-16 offset 与截尾语义。 |
| P3-5 | 核实并保留已有 SDK 异步预热，不新增运行扩展/共享 services 的预热副作用。隔离生产夹具首次成功列表请求约 467 ms，不外推真实会话目录。 |
| P3-6 | 不降低 100 MiB 上传能力。限制流量后直接交原生 multipart 解析，移除中间整包 Blob；写盘使用 File 流，覆盖仍原子提交。 |

### 大文件正确性和内存

实现位于 `lib/runtime-entry-storage.ts`、`lib/jsonl-byte-lines.ts`、`lib/session-entry-fingerprint.ts`，SDK 安装补丁位于 `lib/pi-sdk-entry-storage-patch.mjs` 和 `scripts/patch-pi-sdk-entry-storage.mjs`。目前只接受已复核的 SDK 1.7.0，源结构不匹配时拒绝安装；安装后必须重启进程，已加载的 SDK 类不会被热更新替换。

- 冷视图只保留标量、有界预览和偏移。仅缓存一条不超过 1 MiB 的 JSON 文本，每次解码返回独立对象，避免调用方改动污染已验证快照；小 usage 元数据深冻结，JSON 自有特殊键按属性保存。
- 新会话长大后、重开会话与连续压缩均可启用；没有有效压缩边界时保留完整模型输入。旧分支仍可导航，浏览树不因序列化重新加载全部旧正文。
- 完整新鲜度检查逐行比对 SHA-256 语义指纹，只有全部验证成功才更新冷偏移；外部改写及追加仍拒绝写入并返回 409。SDK 必须重写时先写独立文件、fsync、核对版本再原子替换，避免清空原文件后再读冷正文。
- 16 项存储回归通过，包含真实 SDK 发消息/手动压缩、连续压缩、旧分支、外部同 ID 改写、头部自改写、完整重写、冷读取对象改动及热区对象污染。44,623,176 字节生产夹具通过真实浏览器发送与再次压缩，3 次本地模型 HTTP 请求均只带摘要/保留段，原始文件前缀哈希保持一致。

`node scripts/measure-runtime-entry-storage.mjs --megabytes 300`（两个独立子进程、主动 GC、合成文件 314,863,791 bytes / 1,203 条）：

| 指标 | 原 SDK | 冷存储 |
|---|---:|---:|
| 保留堆 bytes | 315,059,592 | 1,829,296 |
| RSS bytes | 374,243,328 | 160,694,272 |
| 打开并投影 ms | 406.9 | 802.4 |
| 模型上下文消息数 | 3 | 3 |

源文件 SHA-256 保持一致。首次扫描多约 0.4 秒，用于构建偏移和指纹；这是以启动 CPU 换常驻堆的明确代价。以上是合成夹具，不是 31,200 条真实生产会话的部署后测量，不能承诺所有文件都只占 1.83 MB；保留段和目录条数仍影响内存。

### 生产传输与上传

Next 16.4.6 的 Proxy/Response 适配器过滤 `Content-Encoding`，仅重写 `.br` 会传出缺解码标记的压缩内容；真实 HTTP 用例捕捉了这个问题，已撤回 Proxy 改动。最终 `bin/production-server.js` 使用 Next 官方自定义服务器入口，在原生 HTTP 边界传清单内的静态副本，其余请求/升级仍交 Next。复用现有静态传输器保持缓存语义；launcher 的 preview 密钥轮换、IPC、进程身份和端口语义保留，旧构建仍可用原 Next CLI。参考：[Next 自定义服务器](https://nextjs.org/docs/app/guides/custom-server)、[Proxy Node 运行时](https://nextjs.org/docs/app/api-reference/file-conventions/proxy)。

普通生产构建生成 112 个副本，原始 7,212,176 bytes、Brotli 1,698,255 bytes。真实主页面 chunk 原文 1,159,864 bytes，gzip 331,365、Brotli 255,543 bytes（比 gzip 少约 23%）。浏览器首屏 JS 按实际请求去重后重压为 535,501 bytes gzip；不与旧 HTML 全引用基线直接计算降幅。中文、无英文消息、无 nomodule 下载、设置/调试/终端、公式/HTML、刷新恢复、信任冷打开、桌面及 390px 文件提及均已验证。

100 MiB 合成上传成功且落盘大小一致，原生 Node 22 进程 RSS 20ms 采样结果：

| 指标 bytes | 优化前 | 优化后 |
|---|---:|---:|
| 上传前 RSS | 232,046,592 | 225,538,048 |
| 上传中峰值 RSS | 904,581,120 | 642,269,184 |
| 峰值新增 | 672,534,528 | 416,731,136 |

新增占用减少约 38%；原生 FormData 与 Next Proxy 仍有有界缓冲，不能称为恒定内存的 multipart 上传。原 100 MiB 文件、116 MiB 线上请求、128 MiB Proxy 上限保持。超限取消无界源流、流式替换失败保留原文件、权限/链接/覆盖规则的相关测试通过。

### 验收状态

- 最新完整单元/集成回归：670 个文件，5,168 通过、84 原有跳过、0 失败/超时。
- 本机与隔离 Node 22 类型检查通过；完整 ESLint 为 0 错误、76 项既有 warning，`git diff --check` 通过。
- 冻结源码（传输包 SHA-256 `9bddf3b5e7661102a1dfa0b00e5ac74990cf42e0a9b68f6f4b4277d3eb1d9166`）的普通中文构建、Brotli/缓存与首屏依赖、大文件真实模型传输、CLI status/Stop/父进程丢失回收全部通过。独立测试词典构建的完整主浏览器套件（含 11 种尺寸）及 1440px/390px 真实终端套件全部通过。
- 历史英文定位器通过显式 `PI_WEB_E2E_ENGLISH_FIXTURE=1` 的构建注册表替换继续运行；该词典不进入正常生产依赖图。CI 配置先验收普通中文产物，再单独构建历史测试词典；本轮未执行远端 CI。
- `npm pack --dry-run --json` 文件清单核对通过：1,121 个文件，包含原生生产入口、编译后的静态传输器/清单及 SDK 安装补丁；public 中没有 `.test.mjs`。
- 终端历史用例已按 xterm 6 的实际滚动容器等待调色板绘制，而不是读取旧 viewport 的默认黑底；参考 [6.0.0 发布说明](https://github.com/xtermjs/xterm.js/releases/tag/6.0.0)。
- 本轮普通生产首屏 CSS 为 33,388 bytes gzip，7 个首屏脚本；正常构建的英文消息与 nomodule 下载检查通过。

临时传输服务与本轮启动的 `pi-web-linux` 验证容器已停止（停止前核对仅剩容器的 sleep 主进程，无验证服务）。以下产物保留待用户决定；两个源码仓库是交付内容，不删除。

| 位置 | 用途/清理范围 |
|---|---|
| 本机 `/tmp/pi-web-perf-KSVLTi/` | 各轮传输包、最终冻结源码包与 `check-packed-files.mjs` 打包核对脚本。 |
| 本机 `/tmp/pi-web-full-optimization-tests.log`、`/tmp/pi-web-full-optimization-tests-rerun.log`、`/tmp/pi-web-final-optimization-tests.log`、`/tmp/pi-web-optimization-delivery-tests.log`、`/tmp/pi-web-all-final-checks.log` | 失败排查与各轮通过日志。 |
| 本机 `/var/folders/s9/7f1g3zz16t37m2g_30jyvc8h0000gn/T/pi-web-runtime-memory-TO4ush/`、`.../pi-web-runtime-memory-GmdvXc/` | 两轮 300 MiB 合成会话夹具。省略号为同一个 T 目录。 |
| 本机第 11 节列出的 `pi-web-jiti-cache-MgLQpb/`、`pi-web-jiti-cache-gto7Wh/` | 缓存探针夹具；不清理共享的 jiti 默认缓存。 |
| 本机 `.pi/launch.json` 的 `perf-transfer` 配置项 | 临时 HTTP 传输服务定义；只移除此项，保留文件及 `pi-web-dev`。 |
| `/Volumes/syy2t/project/pi-shadow-mind/node_modules/` | 191 项扩展回归的验证依赖，可单独清理；保留仓库源码与 Git 历史。 |
| syynas 容器 `/tmp/pi-web-final-8de076ac/`、`/tmp/pi-web-final-english-b25452ef/` | 本轮两份独立源码、依赖、生产构建与主浏览器日志/trace。 |
| syynas 容器 `/tmp/pi-web-performance-e2e-*/`、`/tmp/pi-web-runtime-storage-e2e-*/`、`/tmp/pi-web-launcher-e2e-*/` | 本审计专用入口产生的临时会话、日志、截图与 100 MiB 合成上传。最新通过目录分别为 `eOK0FR`、`NCWKeL`、`LXGivR` 后缀；上传通过目录为 `v93g3E`、`LTu2T4` 后缀。 |
| syynas 容器 `/tmp/pi-web-terminal-e2e-bjatPK/`、`/tmp/pi-web-terminal-e2e-QgIK65/`、`/tmp/pi-web-terminal-e2e-ew3LrW/` | 旧容器断言失败记录与两轮真实终端通过记录。 |
| syynas 容器 `/tmp/pi-web-final-*.tgz`、`/tmp/pi-web-delivery-*.log`、`/tmp/pi-web-delivery-final-source.tgz`、`/tmp/pi-web-full-browser-final.log`、`/tmp/pi-web-terminal-final.log`、`/tmp/pi-web-*-fix.tgz`、`/tmp/pi-web-check-packed-files.mjs` | 本轮传输包、汇总验证日志与临时核对脚本；具体前缀不包含共享 `/work` 或正式服务。 |

更早轮次的 Windows 独立工作副本及产物仍按第 9/11/12 节清单保留，不自动并入本轮清理范围。


## 14. 审查修复：冷统计、子代理入口与关闭 Shadow 零事件

本轮确认并修复两项审查发现，另按用户要求将 Shadow Mind 关闭行为收紧为不生成任何自身事件。以下均为源码/隔离验证结果，尚未发布、部署或替换用户当前安装的扩展。

- **统计回读回归**：建立不可变冷助手视图时缓存工具调用数，保存在跨 bundle 的 WeakMap 中，不进入 JSONL。应用 `computeSessionStats()` 与 SDK 统计均读取同一元数据；热消息继续实时计算。SDK 安装补丁增加对 1.7.0 `agent-session.js` 统计循环的严格源匹配，两份 SDK 源码均先验证再写入；安装后需重启。
- **实际统计路径验证**：使用真实 SDK 与 `POST /api/sessions/stats` 处理含大正文、工具调用和零工具调用冷助手消息的会话。修复前首次统计触发 4 次冷正文读取；修复后首次读取、追加条目使缓存失效后的轮询、SDK `getSessionStats()` 均为 0 次，工具数、token 与普通文件统计一致。探针同时验证显式读取正文确实会被捕捉，避免无效 I/O 断言。
- **子代理入口**：`subagent-runtime.ts` 在创建 manager 后、交给 SDK 前安装存储适配器。真实子代理生命周期测试先确认注册 wrapper 时适配器已存在，再增长到超过 32 MiB、追加压缩，立即卸载至少 33 条旧记录；保留正文小于 10 KB，SDK 投影与普通重开一致，原文件前缀不变。
- **Shadow 关闭零事件**：`record()` 在 paused 时直接返回，不生成内存诊断或 `shadow-mind-event`。关闭仍执行取消、清批次和真实用量结算；暂停推进代次，迟到的结束与报告在关闭期间及恢复后均丢弃。开启后的正常记录保留。
- **启动恢复**：扩展在 Pi Web 的 RPC `session_start` 写初始化记录之前读取 `pi-web-shadow-mind-state`，最后一次有效记录决定开关，无记录默认关闭，避免先写 `session-config` 再暂停。非 Web/TUI 维持原暂停状态，宿主仍通过原来的会话开关队列幂等对齐，不增加第二份持久化状态。

验证：相关主项目回归 139 项通过；随后 `npm test` 670 个文件、5,179 项通过、84 项原有跳过、0 失败/超时。主项目类型检查、修改文件 ESLint（0 warning）及 `git diff --check` 通过。Shadow 新增 6 项关闭/启动/迟到回报用例，全量 26 个文件、197 项通过，类型检查与构建（含原生 ESM 加载冒烟）通过。SDK 安装脚本幂等验证通过。

新增构建产物 `/Volumes/syy2t/project/pi-shadow-mind/dist/` 用于验证并可供后续安装，已保留；未修改当前已安装扩展。其余临时产物继续按第 13 节清单保留待用户决定。


## 15. 审查修复：关闭恢复后的迟到异常

确认 `launchShadow().catch()` 原先只有活动任务清理，没有代次检查。新增真实启动入口的延迟 Promise 用例复现：关闭再开启后拒绝，会把旧任务错误作为当前 epoch 的 `run-end` 落盘。

修复在清理活动记录、释放调度槽并完成 review 通知之后，比较启动时捕获的 `runEpoch` 与当前 `epoch`，不一致则直接返回。使用启动代次也避免错误发生于正常收尾已删除活动记录之后时，把当前代次错误误丢弃。

回归同时验证：旧代次异常不产生事件或 recentEvents、不触发旧错误标记；当前代次异常仍正常记录；两种情况活动任务均清理，调度槽与 review 完成通知均执行。修复前旧代次用例失败、当前代次用例通过，修复后全量 26 个文件、199 项测试通过，类型检查、构建/原生 ESM 冒烟及 diff-check 通过。

本轮只修改 Shadow 源码与回归、更新验证构建 `dist/` 和本记录，未替换当前安装包、未发布或部署。没有新增临时目录；构建产物继续按第 14 节保留。
