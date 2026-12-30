import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToString } from "react-dom/server";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

test("登录提交保留接管前的输入和没有触发 change 的自动填充", async (t) => {
  const require = createRequire(import.meta.url);
  require.extensions[".css"] = () => {};
  t.after(() => { delete require.extensions[".css"]; });
  const { LoginForm } = jiti("./LoginForm.tsx");
  const page = React.createElement(I18nProvider, null, React.createElement(LoginForm));
  const { window } = new JSDOM(`<div id="root">${renderToString(page)}</div>`, { url: "http://localhost/login" });
  const container = window.document.querySelector("#root");
  const form = container.querySelector("form");
  const submissions = [];
  const globals = {
    window, document: window.document, FormData: window.FormData, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url, options) => {
      submissions.push(JSON.parse(options.body));
      return Response.json({ error: "retry" }, { status: 401 });
    },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  let root;
  t.after(async () => {
    if (root) await React.act(() => root.unmount());
    window.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete globalThis[key];
    }
  });
  form.elements.username.value = "alice";
  form.elements.password.value = "typed";
  form.elements.remember.checked = false;
  const { hydrateRoot } = await import("react-dom/client");
  await React.act(async () => { root = hydrateRoot(container, page); });
  await React.act(async () => form.requestSubmit());
  form.elements.password.value = "autofilled";
  await React.act(async () => form.requestSubmit());
  assert.deepEqual(submissions, [
    { username: "alice", password: "typed", remember: false },
    { username: "alice", password: "autofilled", remember: false },
  ]);
});
