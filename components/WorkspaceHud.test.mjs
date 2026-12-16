import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { I18nContext } = await jiti.import("@/hooks/useI18n");
const { createEnglishTestProvider } = await import("./__fixtures__/i18n-provider.mjs");
const I18nProvider = createEnglishTestProvider(I18nContext);
const { WorkspaceHud, parseTodoWidgetLines } = await jiti.import("./WorkspaceHud.tsx");
const { ComposerContextPill } = await jiti.import("./ComposerContextPill.tsx");
const { countSessionFileMutations } = await jiti.import("@/lib/session-artifacts");

test("parseTodoWidgetLines strips ANSI and parses completed, in_progress, and pending items", () => {
  const widget = {
    key: "rpiv-todos",
    placement: "aboveEditor",
    lines: [
      "● Todos (1/3)",
      "├─ \u001b[32m✓\u001b[0m Finished step",
      "├─ ◐ Working step",
      "└─ ○ Queued step",
    ],
  };
  const items = parseTodoWidgetLines(widget);
  assert.deepEqual(items, [
    { status: "completed", text: "Finished step" },
    { status: "in_progress", text: "Working step" },
    { status: "pending", text: "Queued step" },
  ]);
});


test("WorkspaceHud renders folded sections with dedicated Servers row and no Context/Terminal sections", () => {
  const git = {
    branches: {
      isGit: true,
      projectRoot: "/repo",
      currentBranch: "feat/workspace-hud",
      isWorktree: true,
      branches: ["main", "feat/workspace-hud"],
    },
    status: {
      isGitRepository: true,
      repositoryRoot: "/repo",
      files: [
        { filePath: "/repo/components/WorkspaceHud.tsx", status: "added", code: "A", indexStatus: "A", worktreeStatus: " " },
      ],
      additions: 120,
      deletions: 15,
    },
    loading: false,
    switchingBranch: false,
    error: null,
    refresh() {},
    async switchBranch() { return { ok: true }; },
  };

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(WorkspaceHud, {
        cwd: "/repo/.worktrees/workspace-hud",
        sessionId: "00000000-0000-0000-0000-000000000001",
        isNewSession: false,
        git,
        worktrees: [
          { path: "/repo", branch: "main", isMain: true },
          { path: "/repo/.worktrees/workspace-hud", branch: "feat/workspace-hud", isMain: false },
        ],
        artifacts: [
          { id: "file:/repo/docs/spec.md", kind: "doc", name: "spec.md", path: "/repo/docs/spec.md" },
        ],
        todoWidget: {
          key: "rpiv-todos",
          placement: "aboveEditor",
          lines: ["● Todos (1/2)", "├─ ✓ First", "└─ ○ Second"],
        },
        onSwitchBranch: async () => ({ ok: true }),
        onSelectWorktree() {},
        onOpenFileDiff() {},
        onOpenArtifactFile() {},
        onHideArtifact() {},
        onDeleteArtifactFile: async () => ({ ok: true }),
        ...makeStubSharedPolling([{ id: "srv-active", name: "web", status: "running" }]),
        sharedBackground: {
          ...makeStubSharedPolling().sharedBackground,
          data: { commands: [{ id: "cmd-active", sessionId: "00000000-0000-0000-0000-000000000001", status: "running" }] },
        },
      }),
    ),
  );

  assert.match(html, /workspace-hud-card/);
  assert.match(html, /feat\/workspace-hud/);
  assert.match(html, /workspace-hud/);
  assert.match(html, /\+120/);
  assert.match(html, /-15/);
  assert.match(html, /Changed files/);
  assert.match(html, /Session artifacts/);
  assert.doesNotMatch(html, /spec\.md/);
  assert.match(html, /Servers/);
  assert.match(html, /Background &amp; Scheduled/);
  assert.match(html, /Todo list/);
  assert.match(html, /1\/2/);
  const dom = new JSDOM(html);
  const document = dom.window.document;
  for (const label of ["Session artifacts", "Servers", "Background & Scheduled"]) {
    const header = document.querySelector(`button[title="${label}"]`);
    assert.ok(header, `${label} 入口存在`);
    assert.equal(header.textContent.includes(label), true, "栏目保留文字标题");
    assert.ok(header.getAttribute("aria-label").includes(label), "入口保留读屏名称");
    assert.equal(header.querySelector(".workspace-hud-row-sub"), null, "标题右侧不显示文件名、端口或状态摘要");
  }
  const taskCounts = [...document.querySelectorAll('button[title="Background & Scheduled"] .dev-servers-count')];
  assert.deepEqual(taskCounts.map((badge) => badge.textContent), ["1"]);
  const progress = document.querySelector(".workspace-hud-todo-progress");
  assert.equal(progress.textContent, "50%");
  assert.equal(progress.classList.contains("is-complete"), false);
  dom.window.close();
  // 确认不包含已移除的上下文与终端区块
  assert.doesNotMatch(html, /上下文与用量/);
  assert.doesNotMatch(html, /网页终端/);
});

test("ComposerContextPill renders folder, branch, and worktree triggers in one frosted pill", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ComposerContextPill, {
        cwd: "/repo/.worktrees/hud",
        isNewSession: true,
        git: {
          branches: {
            isGit: true,
            projectRoot: "/repo",
            currentBranch: "feat/hud",
            isWorktree: true,
            branches: ["main", "feat/hud"],
          },
          status: null,
          loading: false,
          switchingBranch: false,
          error: null,
          refresh() {},
          async switchBranch() { return { ok: true }; },
        },
        worktrees: [
          { path: "/repo", branch: "main", isMain: true },
          { path: "/repo/.worktrees/hud", branch: "feat/hud", isMain: false },
        ],
      }),
    ),
  );

  assert.match(html, /composer-context-pill/);
  assert.match(html, /feat\/hud/);
  assert.match(html, /Select worktree/);
  assert.match(html, /Switch Git branch/);
});


test("WorkspaceHud and ComposerContextPill disable branch switching when canSwitch is false", () => {
  const readonlyGit = {
    branches: {
      isGit: true,
      projectRoot: "/repo",
      currentBranch: "main",
      isWorktree: false,
      branches: ["main", "feat/other"],
      canSwitch: false,
    },
    status: null,
    loading: false,
    switchingBranch: false,
    error: null,
    refresh() {},
    async switchBranch() { return { ok: false, error: "Access denied" }; },
  };

  const pillHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ComposerContextPill, {
        cwd: "/repo/sub",
        isNewSession: true,
        git: readonlyGit,
      }),
    ),
  );
  assert.match(pillHtml, /<button type="button" disabled="" class="composer-context-item"[^>]*aria-label="Switch Git branch"/);
  assert.match(pillHtml, /main/);

  const hudHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(WorkspaceHud, {
        cwd: "/repo/sub",
        sessionId: "00000000-0000-0000-0000-000000000002",
        isNewSession: false,
        git: readonlyGit,
        worktrees: [],
        artifacts: [{ id: "file:/repo/sub/out.md", kind: "doc", name: "out.md", path: "/repo/sub/out.md" }],
        onSwitchBranch: async () => ({ ok: false, error: "Access denied" }),
        onSelectWorktree() {},
        onOpenFileDiff() {},
        onOpenArtifactFile() {},
        onHideArtifact() {},
        onDeleteArtifactFile: async () => ({ ok: true }),
      }),
    ),
  );
  assert.match(hudHtml, /<button type="button" disabled="" class="workspace-hud-trigger" title="main">/);
});


test("WorkspaceHud defaults to collapsed on new session even with pre-existing git changes, and renders separate toolbar controls on mobile", () => {
  const dirtyGit = {
    branches: {
      isGit: true,
      projectRoot: "/repo",
      currentBranch: "main",
      isWorktree: false,
      branches: ["main", "feat/demo"],
      canSwitch: true,
    },
    status: {
      isGitRepository: true,
      repositoryRoot: "/repo",
      files: [{ filePath: "/repo/a.ts", status: "modified", code: "M", indexStatus: " ", worktreeStatus: "M" }],
      additions: 10,
      deletions: 2,
    },
    loading: false,
    switchingBranch: false,
    error: null,
    refresh() {},
    async switchBranch() { return { ok: true }; },
  };

  const newSessionHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(WorkspaceHud, {
        cwd: "/repo",
        isNewSession: true,
        git: dirtyGit,
        worktrees: [
          { path: "/repo", branch: "main", isMain: true },
          { path: "/repo-wt", branch: "feat/demo", isMain: false },
        ],
        artifacts: [],
        onSwitchBranch: async () => ({ ok: true }),
        onSelectWorktree() {},
        onOpenFileDiff() {},
        onOpenArtifactFile() {},
        onHideArtifact() {},
        onDeleteArtifactFile: async () => ({ ok: true }),
      }),
    ),
  );
  assert.match(newSessionHtml, /workspace-hud-collapsed/);
  assert.doesNotMatch(newSessionHtml, /workspace-hud-anchor is-expanded/);

  const mobileHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(WorkspaceHud, {
        cwd: "/repo",
        isNewSession: false,
        isMobile: true,
        git: dirtyGit,
        worktrees: [{ path: "/repo", branch: "main", isMain: true }],
        artifacts: [{ id: "file:/repo/a.md", kind: "doc", name: "a.md", path: "/repo/a.md" }],
        onSwitchBranch: async () => ({ ok: true }),
        onSelectWorktree() {},
        onOpenFileDiff() {},
        onOpenArtifactFile() {},
        onHideArtifact() {},
        onDeleteArtifactFile: async () => ({ ok: true }),
      }),
    ),
  );
  const mobileDom = new JSDOM(mobileHtml);
  const toolbar = mobileDom.window.document.querySelector(".workspace-hud-toolbar");
  assert.ok(toolbar, "移动端工作区在正常布局的顶部工具栏中");
  assert.equal(toolbar.querySelector(".workspace-hud-toolbar-trigger").textContent.includes("Workspace"), true);
  assert.equal(toolbar.querySelector(".workspace-hud-toolbar-branch").textContent, "main");
  assert.equal(toolbar.querySelector(".workspace-hud-toolbar-trigger").textContent.includes("main"), false, "分支显示独立于工作区按钮");
  assert.equal(mobileDom.window.document.querySelector(".workspace-hud-anchor"), null, "不再显示悬浮胶囊");
  mobileDom.window.close();

  // 已有会话：入口改成两行，上面是会话标题，下面是「项目 · 分支」，分支仍在独立元素里。
  const titledHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(WorkspaceHud, {
        cwd: "/repo",
        isNewSession: false,
        isMobile: true,
        sessionTitle: "修复侧栏透底",
        git: dirtyGit,
        worktrees: [{ path: "/repo", branch: "main", isMain: true }],
        artifacts: [],
        onSwitchBranch: async () => ({ ok: true }),
        onSelectWorktree() {},
        onOpenFileDiff() {},
        onOpenArtifactFile() {},
        onHideArtifact() {},
        onDeleteArtifactFile: async () => ({ ok: true }),
      }),
    ),
  );
  const titledDom = new JSDOM(titledHtml);
  const titled = titledDom.window.document.querySelector(".workspace-hud-toolbar-titled");
  assert.ok(titled);
  assert.equal(titled.querySelector(".workspace-hud-toolbar-session-title").textContent, "修复侧栏透底");
  assert.equal(titled.querySelector(".workspace-hud-toolbar-project").textContent, "repo");
  assert.equal(titled.querySelector(".workspace-hud-toolbar-branch").textContent, "main");
  assert.equal(titled.querySelector(".workspace-hud-toolbar-trigger").textContent.includes("main"), false);
  titledDom.window.close();
});


async function withHudDom(t, renderInitial) {
  const { window } = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const { document } = window;
  const globals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const container = document.querySelector("#root");
  let root = createRoot(container);
  t.after(async () => {
    await React.act(() => root.unmount());
    window.close();
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  });
  const render = async (props) => {
    await React.act(async () => {
      root.render(React.createElement(I18nProvider, null, React.createElement(WorkspaceHud, props)));
    });
  };
  const remount = async (props) => {
    await React.act(() => root.unmount());
    root = createRoot(container);
    await render(props);
  };
  await render(renderInitial);
  return { container, render, remount };
}

function makeStubSharedPolling(servers = []) {
  return {
    sharedDevServers: {
      data: { servers, configs: [] },
      error: null,
      pending: new Set(),
      async refresh() {},
      async start() {},
      async stop() {},
      async dismiss() {},
    },
    sharedScheduled: {
      data: { tasks: [] },
      error: null,
      pending: new Set(),
      async refresh() {},
      async toggle() {},
      async remove() {},
    },
    sharedBackground: {
      data: { commands: [] },
      error: null,
      pending: new Set(),
      async refresh() {},
      async stop() {},
      async dismiss() {},
    },
  };
}

test("new session auto-expands on equal-line-count edit of an already-dirty file even when git stats stay unchanged", async (t) => {
  const sameDirtyGit = {
    branches: {
      isGit: true,
      projectRoot: "/repo",
      currentBranch: "main",
      isWorktree: false,
      branches: ["main"],
      canSwitch: true,
    },
    status: {
      isGitRepository: true,
      repositoryRoot: "/repo",
      files: [{ filePath: "/repo/a.ts", status: "modified", code: "M", indexStatus: " ", worktreeStatus: "M" }],
      additions: 1,
      deletions: 1,
    },
    loading: false,
    switchingBranch: false,
    error: null,
    refresh() {},
    async switchBranch() { return { ok: true }; },
  };
  const baseProps = {
    cwd: "/repo",
    sessionId: null,
    isNewSession: true,
    git: sameDirtyGit,
    worktrees: [{ path: "/repo", branch: "main", isMain: true }],
    artifacts: [],
    sessionMutationCount: 0,
    onSwitchBranch: async () => ({ ok: true }),
    onSelectWorktree() {},
    onOpenFileDiff() {},
    onOpenArtifactFile() {},
    onHideArtifact() {},
    onDeleteArtifactFile: async () => ({ ok: true }),
    ...makeStubSharedPolling([]),
  };

  const { container, render } = await withHudDom(t, baseProps);
  // 1. 新会话默认收起（即使已有脏文件 a.ts +1/-1）
  assert.ok(container.querySelector(".workspace-hud-collapsed"));
  assert.equal(container.querySelector(".workspace-hud-anchor.is-expanded"), null);

  // 2. 发出首条消息（isNewSession -> false），尚未发生编辑，保持收起
  await render({ ...baseProps, isNewSession: false, sessionId: "sess-equal-edit", sessionMutationCount: 0 });
  assert.ok(container.querySelector(".workspace-hud-collapsed"));
  assert.equal(container.querySelector(".workspace-hud-anchor.is-expanded"), null);

  // 3. 本会话通过 replace 等行数修改了已脏的 a.ts：Git 统计仍是 M / +1/-1，artifacts 仍为空，
  //    但 sessionMutationCount 变为 1，浮卡应自动展开
  await render({ ...baseProps, isNewSession: false, sessionId: "sess-equal-edit", sessionMutationCount: 1 });
  assert.ok(container.querySelector(".workspace-hud-anchor.is-expanded"));
  assert.equal(container.querySelector(".workspace-hud-collapsed"), null);
});

test("pre-existing running project dev server does not prematurely expand a new session; newly started/restarted server does", async (t) => {
  const cleanGit = {
    branches: {
      isGit: true,
      projectRoot: "/repo",
      currentBranch: "main",
      isWorktree: false,
      branches: ["main"],
      canSwitch: true,
    },
    status: {
      isGitRepository: true,
      repositoryRoot: "/repo",
      files: [],
      additions: 0,
      deletions: 0,
    },
    loading: false,
    switchingBranch: false,
    error: null,
    refresh() {},
    async switchBranch() { return { ok: true }; },
  };
  const preExistingServer = {
    id: "srv-1",
    name: "web",
    projectCwd: "/repo",
    cwd: "/repo",
    status: "running",
    managed: true,
    startedAt: 1000,
  };
  const baseProps = {
    cwd: "/repo",
    sessionId: null,
    isNewSession: true,
    git: cleanGit,
    worktrees: [{ path: "/repo", branch: "main", isMain: true }],
    artifacts: [],
    sessionMutationCount: 0,
    onSwitchBranch: async () => ({ ok: true }),
    onSelectWorktree() {},
    onOpenFileDiff() {},
    onOpenArtifactFile() {},
    onHideArtifact() {},
    onDeleteArtifactFile: async () => ({ ok: true }),
    ...makeStubSharedPolling([preExistingServer]),
  };

  const { container, render } = await withHudDom(t, baseProps);
  // 1. 项目已有运行中服务器，新会话阶段保持收起
  assert.ok(container.querySelector(".workspace-hud-collapsed"));
  assert.equal(container.querySelector(".workspace-hud-anchor.is-expanded"), null);

  // 2. 首次发送消息（isNewSession -> false），同一旧服务器仍在运行，不应误判为本会话活动而展开
  await render({ ...baseProps, isNewSession: false, sessionId: "sess-server-baseline" });
  assert.ok(container.querySelector(".workspace-hud-collapsed"));
  assert.equal(container.querySelector(".workspace-hud-anchor.is-expanded"), null);

  // 3. 旧服务器停止也不应触发自动展开
  await render({
    ...baseProps,
    isNewSession: false,
    sessionId: "sess-server-baseline",
    ...makeStubSharedPolling([{ ...preExistingServer, status: "stopped" }]),
  });
  assert.ok(container.querySelector(".workspace-hud-collapsed"));

  // 4. 随后重新启动或新启动服务器实例（startedAt 变化），浮卡自动展开
  await render({
    ...baseProps,
    isNewSession: false,
    sessionId: "sess-server-baseline",
    ...makeStubSharedPolling([{ ...preExistingServer, status: "running", startedAt: 2000 }]),
  });
  assert.ok(container.querySelector(".workspace-hud-anchor.is-expanded"));
  assert.equal(container.querySelector(".workspace-hud-collapsed"), null);
});


test("new session auto-expands when a nested edit succeeds inside a failed codemode script with unchanged git stats", async (t) => {
  const sameDirtyGit = {
    branches: {
      isGit: true,
      projectRoot: "/repo",
      currentBranch: "main",
      isWorktree: false,
      branches: ["main"],
      canSwitch: true,
    },
    status: {
      isGitRepository: true,
      repositoryRoot: "/repo",
      files: [{ filePath: "/repo/a.ts", status: "modified", code: "M", indexStatus: " ", worktreeStatus: "M" }],
      additions: 1,
      deletions: 1,
    },
    loading: false,
    switchingBranch: false,
    error: null,
    refresh() {},
    async switchBranch() { return { ok: true }; },
  };
  const baseProps = {
    cwd: "/repo",
    sessionId: null,
    isNewSession: true,
    git: sameDirtyGit,
    worktrees: [{ path: "/repo", branch: "main", isMain: true }],
    artifacts: [],
    sessionMutationCount: 0,
    onSwitchBranch: async () => ({ ok: true }),
    onSelectWorktree() {},
    onOpenFileDiff() {},
    onOpenArtifactFile() {},
    onHideArtifact() {},
    onDeleteArtifactFile: async () => ({ ok: true }),
    ...makeStubSharedPolling([]),
  };

  const { container, render } = await withHudDom(t, baseProps);
  assert.ok(container.querySelector(".workspace-hud-collapsed"));

  await render({ ...baseProps, isNewSession: false, sessionId: "sess-nested-err", sessionMutationCount: 0 });
  assert.ok(container.querySelector(".workspace-hud-collapsed"));

  // 外层 codemode 因后续步骤报错返回 isError: true，但前面已成功执行 replace（status: "ok"），
  // 且已有脏文件 a.ts 的 Git 统计维持 M / +1/-1 不变
  const messages = [
    {
      role: "assistant",
      timestamp: 6000,
      content: [
        { type: "toolCall", toolCallId: "cm-1", toolName: "codemode", input: { code: "..." } },
      ],
    },
  ];
  const toolResults = new Map([
    [
      "cm-1",
      {
        role: "toolResult",
        toolCallId: "cm-1",
        toolName: "codemode",
        isError: true,
        content: [{ type: "text", text: "Error: later step failed" }],
        nestedCalls: {
          calls: [
            { id: "n1", name: "replace", arguments: { remove_from: "aaaaa", remove_to: "aaaaa", text: "y" }, status: "ok" },
            { id: "n2", name: "bash", arguments: { command: "exit 1" }, status: "error", error: "exit 1" },
          ],
        },
      },
    ],
  ]);
  const mutationCount = countSessionFileMutations(messages, toolResults);
  assert.equal(mutationCount, 1);

  await render({
    ...baseProps,
    isNewSession: false,
    sessionId: "sess-nested-err",
    sessionMutationCount: mutationCount,
  });
  assert.ok(container.querySelector(".workspace-hud-anchor.is-expanded"));
  assert.equal(container.querySelector(".workspace-hud-collapsed"), null);
});


test("工作区保留停止的服务器与任务，已暂停或结束条目默认折叠", async (t) => {
  const polling = makeStubSharedPolling([{ id: "srv-1", name: "web", status: "stopped" }]);
  polling.sharedDevServers.data.configs = [{ name: "web", port: 3000 }];
  polling.sharedBackground.data.commands = [{ id: "cmd-1", sessionId: "sess-idle", status: "exited" }];
  const props = {
    cwd: "/repo", sessionId: "sess-idle", isNewSession: false,
    git: {
      branches: { isGit: true, currentBranch: "main", branches: ["main"] },
      status: { isGitRepository: true, files: [], additions: 0, deletions: 0 },
      refresh() {},
    },
    worktrees: [], artifacts: [],
    onSwitchBranch: async () => ({ ok: true }), onSelectWorktree() {},
    onOpenFileDiff() {}, onOpenArtifactFile() {}, onHideArtifact() {},
    onDeleteArtifactFile: async () => ({ ok: true }),
    ...polling,
  };
  const { container, render } = await withHudDom(t, props);
  await React.act(async () => container.querySelector(".workspace-hud-title-btn").click());
  assert.equal(container.querySelectorAll(".workspace-hud-section:not([data-workspace-mcp])").length, 2);
  await React.act(async () => {
    container.querySelector('button[title="Servers"]').click();
    container.querySelector('button[title="Background & Scheduled"]').click();
  });
  const serverDetails = container.querySelector('[data-workspace-finished="servers"]');
  const taskDetails = container.querySelector('[data-workspace-finished="tasks"]');
  assert.ok(serverDetails && taskDetails, "只有停止记录时也能展开栏目查看历史");
  assert.equal(serverDetails.open, false);
  assert.equal(taskDetails.open, false);
  assert.equal(serverDetails.querySelectorAll(".workspace-hud-row").length, 1, "已停止服务器只出现一次，不与启动配置重复");
  assert.ok([...serverDetails.querySelectorAll("button")].some((button) => button.textContent === "Start"), "仍可重新启动已停止服务器");
  assert.ok([...taskDetails.querySelectorAll("button")].some((button) => button.textContent === "Dismiss"), "仍可移除已结束命令");

  const activeProps = {
    ...props,
    git: { ...props.git, status: { ...props.git.status, files: [{ filePath: "/repo/a.ts", code: "M" }] } },
    artifacts: [{ id: "doc", kind: "doc", name: "spec.md", path: "/repo/spec.md" }],
    todoWidget: { key: "rpiv-todos", lines: ["Todos (0/1)", "└─ ○ 待处理"] },
    sharedDevServers: { ...polling.sharedDevServers, data: { servers: [{ id: "srv-1", name: "web", status: "running" }], configs: [] } },
    sharedBackground: { ...polling.sharedBackground, data: { commands: [{ id: "cmd-1", sessionId: "sess-idle", status: "running" }] } },
  };
  await render(activeProps);
  assert.equal(container.querySelectorAll(".workspace-hud-section:not([data-workspace-mcp])").length, 5);
  assert.equal(container.querySelector(".workspace-hud-todo-progress").textContent, "0%");
  assert.equal(container.querySelector(".workspace-hud-todo-progress").classList.contains("is-complete"), false);
  await render({
    ...activeProps,
    todoWidget: { key: "rpiv-todos", lines: ["Todos (1/1)", "└─ ✓ 已完成"] },
    sharedScheduled: { ...polling.sharedScheduled, data: { enabled: true, tasks: [
      { id: "pending", sessionId: "sess-idle", enabled: true, nextRunAt: Date.now() + 60000 },
      { id: "paused", name: "paused-task", sessionId: "sess-idle", enabled: false, nextRunAt: Date.now() + 60000 },
    ] } },
  });
  assert.equal(container.querySelector(".workspace-hud-todo-progress.is-complete").textContent, "100%");
  const badges = container.querySelectorAll('button[title="Background & Scheduled"] .dev-servers-count');
  assert.deepEqual([...badges].map((badge) => badge.textContent), ["1", "1"], "定时任务与命令分别计数，暂停任务不计入");
  const pausedGroup = container.querySelector('[data-workspace-finished="tasks"]');
  assert.equal(pausedGroup.open, false);
  assert.match(pausedGroup.textContent, /paused-task/);
  assert.ok([...pausedGroup.querySelectorAll("button")].some((button) => button.textContent === "Resume"), "暂停任务保留恢复按钮");
  await render(props);
  assert.equal(container.querySelectorAll(".workspace-hud-section:not([data-workspace-mcp])").length, 2);

  // 待触发的定时任务即使没有运行中的命令，也须保留任务入口。
  await render({
    ...props,
    sharedScheduled: { ...polling.sharedScheduled, data: { tasks: [{ id: "task-1", sessionId: "sess-idle", enabled: true, nextRunAt: Date.now() + 60000 }] } },
  });
  assert.equal(container.querySelectorAll(".workspace-hud-section:not([data-workspace-mcp])").length, 2);
});

test("移动端工作区入口一直留在顶栏，展开、关闭和切换会话不混入 Worktree", async (t) => {
  const branch = "feature/a-very-long-branch-name";
  const props = {
    cwd: "/repo", sessionId: "saved", isNewSession: false, isMobile: true,
    git: { branches: { isGit: true, currentBranch: branch, branches: [branch], canSwitch: false }, status: null, refresh() {} },
    worktrees: [{ path: "/repo", branch, isMain: true }], artifacts: [],
    onSwitchBranch: async () => ({ ok: true }), onSelectWorktree() {}, onOpenFileDiff() {},
    onOpenArtifactFile() {}, onHideArtifact() {}, onDeleteArtifactFile: async () => ({ ok: true }),
    ...makeStubSharedPolling(),
  };
  const { container, render } = await withHudDom(t, props);
  const trigger = container.querySelector(".workspace-hud-toolbar-trigger");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(container.querySelector(".workspace-hud-card"), null);
  assert.equal(container.querySelector(".workspace-hud-toolbar-branch").textContent, branch);
  assert.doesNotMatch(trigger.textContent, /Worktree/);
  await React.act(() => trigger.click());
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.equal(trigger.getAttribute("aria-controls"), container.querySelector(".workspace-hud-card").id);
  assert.equal(container.querySelector(".workspace-hud-mobile-backdrop"), null);
  const escape = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await React.act(() => document.dispatchEvent(escape));
  assert.equal(escape.defaultPrevented, true, "关闭工作区不能让 Escape 继续停止会话");
  assert.equal(container.querySelector(".workspace-hud-card"), null);
  assert.equal(document.activeElement, trigger);
  await React.act(() => trigger.click());
  await render({ ...props, sessionId: "another", isNewSession: false,
    git: { ...props.git, branches: { ...props.git.branches, currentBranch: "other-branch" } },
  });
  assert.equal(container.querySelector(".workspace-hud-toolbar-trigger").getAttribute("aria-expanded"), "false");
  assert.equal(container.querySelector(".workspace-hud-toolbar-branch").textContent, "other-branch");
});


test("产物行展示文件名和相对目录，整行悬浮保留全路径", async (t) => {
  const filePath = "/repo/docs/plans/report.md";
  const opened = [];
  const { container } = await withHudDom(t, {
    cwd: "/repo", sessionId: "artifact-layout", isNewSession: false,
    git: { branches: { isGit: false }, status: null, refresh() {} },
    worktrees: [], artifacts: [{ id: `file:${filePath}`, kind: "doc", name: "report.md", path: filePath }],
    onSwitchBranch: async () => ({ ok: true }), onSelectWorktree() {}, onOpenFileDiff() {},
    onOpenArtifactFile(...args) { opened.push(args); }, onHideArtifact() {},
    onDeleteArtifactFile: async () => ({ ok: true }), ...makeStubSharedPolling(),
  });
  const header = container.querySelector(".workspace-hud-section:not([data-workspace-mcp]) .workspace-hud-sec-header");
  await React.act(() => header.click());
  const row = container.querySelector('.workspace-hud-row[role="button"]');
  assert.ok(row);
  assert.equal(row.getAttribute("title"), filePath);
  assert.equal(row.querySelector(".workspace-hud-row-title").textContent, "report.md");
  assert.equal(row.querySelector(".workspace-hud-row-main .workspace-hud-row-sub").textContent, "docs/plans");
  await React.act(() => row.click());
  assert.deepEqual(opened, [[filePath, "report.md"]]);
});

test("工作区卡片的折叠与栏目开合保存在前端缓存并对所有会话共享", async (t) => {
  const git = {
    branches: {
      isGit: true,
      projectRoot: "/repo",
      currentBranch: "main",
      isWorktree: false,
      branches: ["main"],
      canSwitch: true,
    },
    status: {
      isGitRepository: true,
      repositoryRoot: "/repo",
      files: [{ filePath: "/repo/a.ts", status: "modified", code: "M", indexStatus: " ", worktreeStatus: "M" }],
      additions: 3,
      deletions: 1,
    },
    loading: false,
    switchingBranch: false,
    error: null,
    refresh() {},
    async switchBranch() { return { ok: true }; },
  };
  const baseProps = {
    cwd: "/repo",
    sessionId: "sess-a",
    isNewSession: false,
    git,
    worktrees: [{ path: "/repo", branch: "main", isMain: true }],
    artifacts: [],
    onSwitchBranch: async () => ({ ok: true }),
    onSelectWorktree() {},
    onOpenFileDiff() {},
    onOpenArtifactFile() {},
    onHideArtifact() {},
    onDeleteArtifactFile: async () => ({ ok: true }),
    ...makeStubSharedPolling(),
  };
  const { container, render, remount } = await withHudDom(t, baseProps);
  // 已有会话且有改动，未保存过偏好时仍按原逻辑展开。
  assert.ok(container.querySelector(".workspace-hud-anchor.is-expanded"));

  // 在 A 会话折叠整卡，选择写入前端缓存。
  await React.act(() => container.querySelector(".workspace-hud-title-btn").click());
  assert.ok(container.querySelector(".workspace-hud-collapsed"));
  assert.equal(window.localStorage.getItem("pi-web:workspace-hud-collapsed"), "true");

  // 切到另一条同样有改动的会话：保持折叠，不被会话活动默认展开。
  await render({ ...baseProps, sessionId: "sess-b" });
  assert.ok(container.querySelector(".workspace-hud-collapsed"));
  assert.equal(container.querySelector(".workspace-hud-anchor.is-expanded"), null);

  // 在 B 会话展开整卡和「Changed files」栏目，两个状态都写入前端缓存。
  await React.act(() => container.querySelector(".workspace-hud-title-btn").click());
  assert.ok(container.querySelector(".workspace-hud-anchor.is-expanded"));
  const changesHeader = [...container.querySelectorAll(".workspace-hud-sec-header")]
    .find((button) => button.textContent.includes("Changed files"));
  assert.ok(changesHeader);
  await React.act(() => changesHeader.click());
  assert.ok(container.querySelector(".workspace-hud-sec-list"));
  assert.equal(JSON.parse(window.localStorage.getItem("pi-web:workspace-hud-sections")).changes, true);
  assert.equal(window.localStorage.getItem("pi-web:workspace-hud-collapsed"), "false");

  // 真实切换会话时 ChatWindow 会重新挂载：新实例仍从缓存恢复展开状态和栏目开合。
  await remount({ ...baseProps, sessionId: "sess-a" });
  assert.ok(container.querySelector(".workspace-hud-anchor.is-expanded"));
  assert.equal(container.querySelector(".workspace-hud-collapsed"), null);
  const openSectionList = container.querySelector(".workspace-hud-sec-list");
  assert.ok(openSectionList);
  assert.match(openSectionList.textContent, /a\.ts/);
});
