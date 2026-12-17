import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./useSidebarPreferences.ts", import.meta.url), "utf8");
const clientSource = await readFile(new URL("../lib/sidebar-preferences-client.ts", import.meta.url), "utf8");

test("窗口重新聚焦或恢复可见时从服务端同步", () => {
  assert.match(source, /window\.addEventListener\("focus", refreshAfterWrites\)/);
  assert.match(source, /document\.addEventListener\("visibilitychange", refreshAfterWrites\)/);
  assert.match(source, /operationChainRef\.current = operationChainRef\.current\.then\(refresh\)/);
});

test("共享 reducer 同时驱动乐观状态和服务端动作", () => {
  assert.match(source, /reduceSidebarPreferences\(preferencesRef\.current, action, false\)/);
  assert.doesNotMatch(source, /localStorage/);
  assert.match(clientSource, /SESSION_ORDER_STORAGE_KEY/);
  assert.match(clientSource, /PINNED_SESSIONS_STORAGE_KEY/);
});

test("普通更新通过 adapter 在冲突后有界重放", () => {
  assert.match(source, /patchSidebarPreferencesWithRetry\(revisionRef\.current, action\)/);
  assert.match(clientSource, /rebaseSidebarPreferenceAction\(first\.preferences, action\)/);
  assert.equal((clientSource.match(/if \(!first\.conflict\)/g) ?? []).length, 1);
});

test("会话清理只提交首次完整列表之后明确消失的 ID", () => {
  assert.match(source, /previousSessionIdsRef/);
  assert.match(source, /const removed = \[\.\.\.previous\]\.filter/);
  assert.match(source, /type: "remove_sessions",\s*ids: removed/);
  assert.doesNotMatch(source, /prune_sessions|validIds/);
});

test("旧浏览器偏好只在服务端迁移未完成时提交", () => {
  assert.match(source, /!snapshot\.legacyMigrationCompleted && hasLegacy/);
  assert.match(source, /if \(snapshot\.legacyMigrationCompleted\) clearLegacySidebarPreferences\(\)/);
  assert.match(source, /operationChainRef\.current = operationChainRef\.current\.then\(loadAndMigrate\)/);
});

test("toggleSessionTopPinned 读取最新偏好 ref，未进列表的新置顶会话也可立即取消置顶", () => {
  assert.match(source, /const isTopPinned = preferencesRef\.current\.topPinnedSessionIds\.includes\(sessionId\);/);
  assert.match(source, /type: "set_session_top_pinned",\s*sessionId,\s*topPinned: !isTopPinned/);
  assert.doesNotMatch(source, /!topPinnedSessionIdSet\.has\(sessionId\)/);
});

test("会话列表缺项、取消置顶和删除末条会话都保留目录，手动移除才清理", async () => {
  const { JSDOM } = await import("jsdom");
  const { createJiti } = await import("jiti");
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  const prevFetch = globalThis.fetch;
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window },
    document: { configurable: true, value: dom.window.document },
    navigator: { configurable: true, value: dom.window.navigator },
  });
  try {
    const { act, cleanup, renderHook } = await import("@testing-library/react");
    const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
    const { useSidebarPreferences } = await jiti.import("./useSidebarPreferences.ts");
    const { emptySidebarPreferences, reduceSidebarPreferences } = await jiti.import("../lib/sidebar-preference-state.ts");

    const session = (id) => ({ id, cwd: `/repo-${id}`, created: "", modified: "" });
    let server = {
      ...emptySidebarPreferences(),
      revision: 1,
      legacyMigrationCompleted: true,
      topPinnedSessionIds: ["a", "b", "c"],
      topPinnedProjectOrder: ["/repo-a", "/repo-b", "/repo-c"],
    };
    const patches = [];
    globalThis.fetch = async (_url, init) => {
      if (init?.method === "PATCH") {
        const { action, expectedRevision } = JSON.parse(init.body);
        patches.push(action);
        assert.equal(expectedRevision, server.revision);
        server = reduceSidebarPreferences(server, action, true);
      }
      return { ok: true, status: 200, json: async () => ({ preferences: structuredClone(server) }) };
    };

    const hook = renderHook(({ sessions }) => useSidebarPreferences(sessions, true), {
      initialProps: { sessions: [session("a"), session("c")] },
    });
    await act(async () => {});
    // 会话列表暂时缺少 b 时，不发出清理请求，也不改乱服务端顺序。
    assert.deepEqual(server.topPinnedProjectOrder, ["/repo-a", "/repo-b", "/repo-c"]);
    assert.equal(patches.length, 0);

    // 列表补齐 b 后依然保持原顺序 A -> B -> C。
    await act(async () => hook.rerender({ sessions: [session("a"), session("b"), session("c")] }));
    await act(async () => {});
    assert.deepEqual(server.topPinnedProjectOrder, ["/repo-a", "/repo-b", "/repo-c"]);
    assert.equal(patches.length, 0);

    await act(async () => hook.result.current.toggleSessionTopPinned("b"));
    await act(async () => {});
    assert.deepEqual(server.topPinnedSessionIds, ["a", "c"]);
    assert.deepEqual(server.topPinnedProjectOrder, ["/repo-a", "/repo-b", "/repo-c"]);

    await act(async () => hook.rerender({ sessions: [session("b"), session("c")] }));
    await act(async () => {});
    assert.deepEqual(server.topPinnedSessionIds, ["c"]);
    assert.deepEqual(server.topPinnedProjectOrder, ["/repo-a", "/repo-b", "/repo-c"]);
    await act(async () => hook.result.current.removeTopPinnedProject("/repo-a"));
    assert.deepEqual(server.topPinnedProjectOrder, ["/repo-b", "/repo-c"]);
    assert.deepEqual(server.topPinnedSessionIds, ["c"]);

    cleanup();
  } finally {
    Object.defineProperties(globalThis, {
      window: { configurable: true, value: prevWindow },
      document: { configurable: true, value: prevDocument },
      navigator: { configurable: true, value: prevNavigator },
    });
    globalThis.fetch = prevFetch;
  }
});

for (const operation of ["unpin", "remove"]) {
  test(`前序请求冲突后，排队的${operation === "unpin" ? "取消置顶" : "删除会话"}不会清理仍有远端置顶会话的项目组序`, async () => {
    const { JSDOM } = await import("jsdom");
    const { createJiti } = await import("jiti");
    const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
    const previousDescriptors = Object.fromEntries(
      ["window", "document", "navigator", "fetch"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
    );
    Object.defineProperties(globalThis, {
      window: { configurable: true, value: dom.window },
      document: { configurable: true, value: dom.window.document },
      navigator: { configurable: true, value: dom.window.navigator },
    });
    const { act, cleanup, renderHook } = await import("@testing-library/react");
    try {
      const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
      const { useSidebarPreferences } = await jiti.import("./useSidebarPreferences.ts");
      const { emptySidebarPreferences, reduceSidebarPreferences } = await jiti.import("../lib/sidebar-preference-state.ts");
      let server = {
        ...emptySidebarPreferences(),
        revision: 1,
        legacyMigrationCompleted: true,
        topPinnedSessionIds: ["a1", "a2", "b", "c"],
        topPinnedProjectOrder: ["/b", "/a", "/c"],
      };
      const acceptedActions = [];
      let conflicts = 0;
      let releaseConflict;
      const conflictGate = new Promise((resolve) => { releaseConflict = resolve; });
      globalThis.fetch = async (_url, init) => {
        if (init?.method === "PATCH") {
          const { action, expectedRevision } = JSON.parse(init.body);
          if (expectedRevision !== server.revision) {
            conflicts += 1;
            const snapshot = structuredClone(server);
            await conflictGate;
            return { ok: false, status: 409, json: async () => ({ preferences: snapshot }) };
          }
          acceptedActions.push(action);
          server = reduceSidebarPreferences(server, action, true);
        }
        const snapshot = structuredClone(server);
        return { ok: true, status: 200, json: async () => ({ preferences: snapshot }) };
      };
      const sessions = ["a1", "a2", "a3", "b", "c"].map((id) => ({
        id, cwd: id.startsWith("a") ? "/a" : `/${id}`, created: "", modified: "",
      }));
      const hook = renderHook(({ sessions }) => useSidebarPreferences(sessions, true), {
        initialProps: { sessions },
      });
      await act(async () => {});

      // 另一窗口新增同项目的置顶；本窗口尚未读到该偏好，连续提交两次清理。
      server = reduceSidebarPreferences(server, {
        type: "set_session_top_pinned", sessionId: "a3", topPinned: true, projectId: "/a",
      }, true);
      await act(async () => {
        if (operation === "unpin") {
          hook.result.current.toggleSessionTopPinned("a1");
          hook.result.current.toggleSessionTopPinned("a2");
        } else {
          hook.rerender({ sessions: sessions.filter((session) => session.id !== "a1") });
        }
      });
      if (operation === "remove") {
        await act(async () => {
          hook.rerender({ sessions: sessions.filter((session) => !["a1", "a2"].includes(session.id)) });
        });
      }
      await act(async () => { releaseConflict(); });

      assert.equal(conflicts, 1);
      assert.deepEqual(server.topPinnedSessionIds, ["a3", "b", "c"]);
      assert.deepEqual(server.topPinnedProjectOrder, ["/b", "/a", "/c"]);
      assert.deepEqual(hook.result.current.topPinnedProjectOrder, server.topPinnedProjectOrder);
      assert.ok(acceptedActions.every((action) => !action.removeProjectId && !action.removedTopPinnedProjectIds));
    } finally {
      cleanup();
      dom.window.close();
      for (const [key, descriptor] of Object.entries(previousDescriptors)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    }
  });
}

test("首份偏好返回或明确失败后才放行依赖置顶集合的定位", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
  const previousDescriptors = Object.fromEntries(
    ["window", "document", "navigator", "fetch"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window },
    document: { configurable: true, value: dom.window.document },
    navigator: { configurable: true, value: dom.window.navigator },
  });
  const { act, cleanup, renderHook } = await import("@testing-library/react");
  try {
    const { createJiti } = await import("jiti");
    const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
    const { useSidebarPreferences } = await jiti.import("./useSidebarPreferences.ts");
    const { emptySidebarPreferences } = await jiti.import("../lib/sidebar-preference-state.ts");

    let releaseFirst;
    globalThis.fetch = async () => new Promise((resolve) => {
      releaseFirst = () => resolve({
        ok: true,
        status: 200,
        json: async () => ({
          preferences: {
            ...emptySidebarPreferences(),
            revision: 1,
            legacyMigrationCompleted: true,
            topPinnedSessionIds: ["s1"],
          },
        }),
      });
    });
    const success = renderHook(() => useSidebarPreferences([], true));
    assert.equal(success.result.current.preferencesReady, false, "首份偏好返回前不能放行");

    await act(async () => {});
    assert.equal(typeof releaseFirst, "function");
    await act(async () => { releaseFirst(); });
    await act(async () => {});
    assert.equal(success.result.current.preferencesReady, true);
    assert.deepEqual(success.result.current.rawTopPinnedSessionIds, ["s1"]);
    cleanup();

    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: "boom" }) });
    const failed = renderHook(() => useSidebarPreferences([], true));
    await act(async () => {});
    // 明确失败也放行，避免定位请求一直悬着；此时按当前空集合判定是刻意的降级。
    assert.equal(failed.result.current.preferencesReady, true);
  } finally {
    cleanup();
    dom.window.close();
    for (const [key, descriptor] of Object.entries(previousDescriptors)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
