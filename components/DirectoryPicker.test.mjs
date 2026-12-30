import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
Object.defineProperties(globalThis, {
  window: { configurable: true, value: dom.window },
  document: { configurable: true, value: dom.window.document },
  navigator: { configurable: true, value: dom.window.navigator },
  HTMLElement: { configurable: true, value: dom.window.HTMLElement },
  Node: { configurable: true, value: dom.window.Node },
  IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true, writable: true },
});

const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react");
const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" }, tsconfigPaths: true,
});
const { DirectoryPicker } = await jiti.import("./DirectoryPicker.tsx");
const { I18nContext } = await jiti.import("@/hooks/useI18n");
const { createEnglishTestProvider } = await import("./__fixtures__/i18n-provider.mjs");
const I18nProvider = createEnglishTestProvider(I18nContext);

afterEach(() => cleanup());

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function mount(strict = false) {
  return render(React.createElement(I18nProvider, null,
    React.createElement(DirectoryPicker, {
      initialPath: "/first",
      onCancel() {},
      onSelect() {},
    })), { reactStrictMode: strict });
}

for (const strict of [true, false]) {
  test(strict ? "严格模式首次打开只浏览一次" : "在途的相同路径提交只浏览一次，失败后可重试", async (t) => {
    const pending = deferred();
    const fetch = t.mock.method(globalThis, "fetch", () => pending.promise);
    mount(strict);
    const input = document.getElementById("directory-path");
    if (!strict) fireEvent.submit(input.form);
    assert.equal(fetch.mock.callCount(), 1);
    input.blur();
    await act(async () => pending.reject(new Error("denied")));
    assert.ok(document.activeElement === input);
    fetch.mock.mockImplementation(async () => jsonResponse({ path: "/physical" }));
    await act(async () => { fireEvent.submit(input.form); });
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(input.value, "/physical");
    await act(async () => { fireEvent.submit(input.form); });
    assert.equal(fetch.mock.callCount(), 3);
  });
}

test("迟到的目录列表响应不会覆盖最新一次浏览结果", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", (url) => {
    const pending = deferred();
    requests.push({ url: String(url), pending });
    return pending.promise;
  });

  mount();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/cwd/browse?path=%2Ffirst");

  const input = document.getElementById("directory-path");
  fireEvent.change(input, { target: { value: "/second" } });
  // 初始请求还没返回（Go 按钮此时禁用），直接提交表单模拟 Enter 发起新一次浏览。
  fireEvent.submit(input.closest("form"));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, "/api/cwd/browse?path=%2Fsecond");

  await act(async () => {
    requests[1].pending.resolve(jsonResponse({
      path: "/second",
      parentPath: "/",
      directories: [{ name: "newest", path: "/second/newest" }],
    }));
    await flush();
  });
  assert.equal(input.value, "/second");
  assert.ok(screen.getByText("newest"));

  // 较早的请求在最新请求之后才返回：它的目录和路径都不能再写回界面。
  await act(async () => {
    requests[0].pending.resolve(jsonResponse({
      path: "/first",
      parentPath: "/",
      directories: [{ name: "stale", path: "/first/stale" }],
    }));
    await flush();
  });
  assert.equal(input.value, "/second");
  assert.equal(screen.queryByText("stale"), null);
  assert.ok(screen.getByText("newest"));
});

test("目录列表迟到时用户已经输入的路径保持不变", async (t) => {
  const pending = deferred();
  t.mock.method(globalThis, "fetch", () => pending.promise);

  mount();
  const input = document.getElementById("directory-path");
  fireEvent.change(input, { target: { value: "/typed" } });

  await act(async () => {
    pending.resolve(jsonResponse({
      path: "/first",
      parentPath: "/",
      directories: [{ name: "listed", path: "/first/listed" }],
    }));
    await flush();
  });

  // 列表照常展示，但路径输入框不被迟到的响应改写成 /first。
  assert.equal(input.value, "/typed");
  assert.ok(screen.getByText("listed"));
  assert.equal(screen.queryByText("Loading directories…"), null);
  assert.equal(screen.getByRole("button", { name: "New directory" }).disabled, true);
});
