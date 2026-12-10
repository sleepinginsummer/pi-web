import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const railSource = readFileSync(new URL("./SidebarRail.tsx", import.meta.url), "utf8");
const cssSource = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

test("导轨顺序固定为 消息 → 置顶 → 团队 → 项目", () => {
  assert.match(railSource, /const ORDER: SidebarRailView\[\] = \["messages", "pinned", "teams", "projects"\];/);
});

test("导轨底部是回收站与设置，不再有主题切换", () => {
  assert.match(railSource, /onOpenTrash/);
  assert.match(railSource, /onOpenSettings/);
  assert.match(railSource, /trash\.title/);
  assert.match(railSource, /common\.settings/);
  assert.doesNotMatch(railSource, /theme|sun|moon/i);
});

test("三个角标各占一角：红右上、黄右下、运行中转圈左下", () => {
  assert.match(railSource, /className="sidebar-rail-badge is-unread"/);
  assert.match(railSource, /className="sidebar-rail-badge is-ask"/);
  assert.match(railSource, /className="sidebar-rail-run"/);
  assert.match(cssSource, /\.sidebar-rail-badge\.is-unread \{[^}]*top: -7px;[^}]*right: -7px;/s);
  assert.match(cssSource, /\.sidebar-rail-badge\.is-ask \{[^}]*bottom: -7px;[^}]*right: -7px;/s);
  assert.match(cssSource, /\.sidebar-rail-run \{[^}]*bottom: -7px;[^}]*left: -7px;/s);
});

test("导轨菜单选中时保留左侧蓝条（桌面），移动端用底部蓝条", () => {
  assert.match(cssSource, /\.sidebar-rail-item\.is-active::before \{[^}]*left: -3px;[^}]*background: var\(--accent\);/s);
  assert.match(cssSource, /\.sidebar-rail\.is-horizontal \.sidebar-rail-item\.is-active::after/);
});

test("支持桌面竖排与移动端横排两种布局", () => {
  assert.match(railSource, /variant\?: "vertical" \| "horizontal"/);
  assert.match(railSource, /is-horizontal/);
  assert.match(cssSource, /\.sidebar-rail\.is-horizontal \{/);
});

test("双击红点定位下一个未读会话", () => {
  assert.match(railSource, /title="双击定位下一个未读会话"/);
  // 红点在按钮里，双击会先触发两次 click：必须拦下，否则会把视图切走。
  assert.match(railSource, /onDoubleClick=\{\(event\) => \{[\s\S]*?event\.stopPropagation\(\);\s*onJump\?\.\(\);/);
  // 每次双击都按自己那一项的范围走。
  assert.match(railSource, /onJump=\{onUnreadDoubleClick \? \(\) => onUnreadDoubleClick\(item\) : undefined\}/);
  assert.match(railSource, /onUnreadDoubleClick\?: \(view: SidebarRailView\) => void;/);
});
