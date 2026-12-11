import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const lazySource = await readFile(new URL("./lazy.tsx", import.meta.url), "utf8");
const sidebarSource = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const explorerSource = await readFile(new URL("./FileExplorer.tsx", import.meta.url), "utf8");

// 首屏 section 里出现这些组件就意味着拆分没生效：它们只在显式操作后才渲染。
const LAZY_MODULES = [
  "FileExplorer",
  "TeamSidebarSection",
  "TrashPanel",
  "DirectoryPicker",
  "BranchNavigator",
  "MessageStash",
  "ToolSettingsDialog",
  "ChatMinimap",
  "InputPalettes",
];

test("低频组件只在 lazy.tsx 里按需加载", async () => {
  for (const moduleName of LAZY_MODULES) {
    assert.ok(lazySource.includes(`import("./${moduleName}")`), moduleName);
  }
  for (const relative of [
    "./FileExplorer",
    "./TeamSidebarSection",
    "./TrashPanel",
    "./DirectoryPicker",
    "./BranchNavigator",
    "./MessageStash",
    "./ToolSettingsDialog",
    "./ChatMinimap",
  ]) {
    // 只允许类型导入（编译后消失），值导入会把模块重新拉回首屏 chunk。
    assert.doesNotMatch(
      sidebarSource,
      new RegExp(`import \\{[^}]*\\} from "${relative.replace(/[.]/g, "\\.")}"`),
      `${relative} 不能再静态引入`,
    );
  }
});

test("每个按需组件都关掉服务端渲染，且 options 是字面量", () => {
  const calls = lazySource.match(/dynamic\(/g) ?? [];
  const options = lazySource.match(/\{ ssr: false, loading: NoPlaceholder \}/g) ?? [];
  assert.ok(calls.length >= LAZY_MODULES.length);
  assert.equal(options.length, calls.length, "options 必须是字面量，共享常量会被编译期拒绝");
  assert.doesNotMatch(lazySource, /const loadOptions/);
});

test("next/dynamic 拿不到 ref，FileExplorer 的句柄从 handleRef 传入", () => {
  // next/dynamic 的 ref 是它自己的 retry 句柄，组件收不到；用普通 prop 交实例。
  assert.match(explorerSource, /handleRef\?: Ref<FileExplorerHandle>/);
  assert.match(explorerSource, /useImperativeHandle\(handleRef \?\? ref,/);
  assert.match(sidebarSource, /<LazyFileExplorer\s+handleRef=\{fileExplorerRef\}/);
});
