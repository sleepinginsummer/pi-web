import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, Script } from "node:vm";
import ts from "typescript";

// 把 hook 和它依赖的 useStoredChoice.ts 编译到沙箱里运行，
// 其余依赖只有 React 与 useIsMobile 替身。
const compile = (file) => new Script(`(function (exports, require) {\n${ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText}\n})`);
const script = compile("./useEnterSendMode.ts");
const storeScript = compile("./useStoredChoice.ts");
const KEY = "pi-enter-send-mode";

// 每个 fixture 用全新模块：存储模块会在模块级缓存选择。
function fixture({ initial = {}, mobile = false, server = false } = {}) {
  const stored = new Map(Object.entries(initial));
  let unsubscribe = null;
  const react = {
    useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot) {
      if (server) return getServerSnapshot();
      unsubscribe ??= subscribe(() => {});
      return getSnapshot();
    },
  };
  const context = createContext({
    ...(!server && {
      window: {
        localStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
        addEventListener() {},
        removeEventListener() {},
      },
    }),
  });
  const viewport = { mobile };
  const require = (id) => {
    if (id === "react") return react;
    if (id === "./useStoredChoice") return run(storeScript);
    if (id === "./useIsMobile") return { useIsMobile: () => (server ? false : viewport.mobile) };
    throw new Error(`Unexpected import ${id}`);
  };
  const run = (moduleScript) => {
    const moduleExports = {};
    moduleScript.runInContext(context)(moduleExports, require);
    return moduleExports;
  };
  return { ...run(script), stored, viewport };
}

test("本浏览器没有选择时，桌面 Enter 发送、手机 Ctrl/Cmd+Enter 发送", () => {
  assert.equal(fixture().useEnterSendMode(), "enter");
  assert.equal(fixture({ mobile: true }).useEnterSendMode(), "ctrlEnter");
  assert.equal(fixture({ mobile: true, initial: { [KEY]: "bogus" } }).useEnterSendMode(), "ctrlEnter");
  assert.equal(fixture({ server: true, initial: { [KEY]: "ctrlEnter" } }).useEnterSendMode(), "enter");
});

test("本浏览器明确选择的发送键在手机上同样生效（#2016）", () => {
  assert.equal(fixture({ mobile: true, initial: { [KEY]: "enter" } }).useEnterSendMode(), "enter");
  assert.equal(fixture({ initial: { [KEY]: "ctrlEnter" } }).useEnterSendMode(), "ctrlEnter");

  const phone = fixture({ mobile: true });
  phone.setEnterSendMode("enter");
  assert.equal(phone.stored.get(KEY), "enter", "在手机上选择 Enter 会被保存");
  assert.equal(phone.useEnterSendMode(), "enter");

  const desktop = fixture();
  desktop.setEnterSendMode("enter");
  assert.equal(desktop.stored.get(KEY), "enter", "选择当前已显示的选项也会写成明确选择");
  desktop.viewport.mobile = true;
  assert.equal(desktop.useEnterSendMode(), "enter", "明确选择的 Enter 在手机宽度下仍生效");
});

test("生效模式取已保存选择，否则按设备默认值", () => {
  const { effectiveEnterSendMode } = fixture();
  assert.equal(effectiveEnterSendMode("unset", false), "enter");
  assert.equal(effectiveEnterSendMode("unset", true), "ctrlEnter");
  assert.equal(effectiveEnterSendMode("enter", true), "enter");
  assert.equal(effectiveEnterSendMode("ctrlEnter", false), "ctrlEnter");
});
