import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

// 顶栏「刷新」是「真重开」：读取走挂载那条整页加载，但组件没有卸载，历史窗口
// 自己不会回到默认值——不收回的话，翻出来的几百条仍然挂在那里，看起来还是只补了尾部。
test("顶栏刷新登记的是读完再收回历史窗口的那条", () => {
  assert.match(
    source,
    /const refreshSessionView = useCallback\(async \(\): Promise<boolean> => \{\s*const reloaded = await refreshSession\(\);\s*if \(reloaded\) setRenderWindow\(\{ key: renderWindowKey, count: VISIBLE_PAGE_SIZE, offset: 0 \}\);\s*return reloaded;\s*\}, \[refreshSession, renderWindowKey\]\);/,
  );
  // 结果要原样交回顶栏：只有真的重开过整页才该显示完成对勾（返回 false 或抛错都不给）。
  assert.match(source, /const reloaded = await refreshSession\(\);/);
  assert.match(source, /return reloaded;/);
  assert.match(source, /onSessionRefreshChange\?\.\(refreshSessionView\)/);
  // 直接登记 refreshSession 就会漏掉这一层。
  assert.doesNotMatch(source, /onSessionRefreshChange\?\.\(refreshSession\)/);
});

// 登记的生命周期仍然跟着 ChatWindow：卸载时收回，别让顶栏按钮点到已经卸载的实例。
test("刷新入口随 ChatWindow 卸载收回", () => {
  const registration = source.slice(
    source.indexOf("const refreshSessionView = useCallback"),
    source.indexOf("const visibleCount = renderWindow.key"),
  );
  assert.match(registration, /return \(\) => onSessionRefreshChange\?\.\(null\);/);
  assert.match(registration, /\}, \[onSessionRefreshChange, refreshSessionView\]\);/);
});
