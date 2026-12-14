import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./SessionItem.tsx", import.meta.url), "utf8");
const mutationSource = await readFile(new URL("../hooks/useSessionItemMutations.ts", import.meta.url), "utf8");
const deleteClientSource = await readFile(new URL("../lib/session-delete-client.ts", import.meta.url), "utf8");

test("Shift+click 只跳过选择步骤，归档仍需二次确认", () => {
  assert.match(source, /mutations\.requestDelete\(!isMobile && event\.shiftKey\)/);
  assert.match(mutationSource, /setDeleteStep\(skipToArchive \? "archive" : "choose"\);/);
  assert.doesNotMatch(mutationSource, /if \(skip\w*\) void performDelete/);
});

test("删除确认条先选归档或删除，再对所选操作二次确认", () => {
  const confirmSource = source.slice(source.indexOf("function SessionDeleteConfirm("), source.indexOf("function SessionRenameInput("));
  // 第一步只切换步骤，不执行删除。
  assert.match(confirmSource, /onClick=\{\(\) => onChoose\("archive"\)\}/);
  assert.match(confirmSource, /onClick=\{\(\) => onChoose\("permanent"\)\}/);
  assert.match(confirmSource, /onClick=\{\(\) => onConfirm\(step\)\}/);
  assert.match(confirmSource, /label=\{t\("sidebar\.back"\)\} onClick=\{onBack\}/);
  assert.match(source, /onChoose=\{mutations\.chooseDeleteMode\} onConfirm=\{\(mode\) => void mutations\.performDelete\(mode\)\}/);
  assert.match(deleteClientSource, /mode === "permanent" \? "\?mode=permanent" : ""/);
});

test("does not register row-level session deletion shortcuts", () => {
  assert.doesNotMatch(source, /const handleKeyDown/);
  assert.doesNotMatch(source, /onKeyDown=\{handleKeyDown\}/);
});

test("彩色时间卡片保留颜色，移除后方图钉", () => {
  assert.match(source, /paddingRight: 8/);
  assert.match(source, /background: mutations\.confirmDelete \? "color-mix\(in srgb, #ef4444 8%, var\(--bg-panel\)\)" : isSelected/);
  assert.match(source, /data-session-pin-marker data-session-time/);
  assert.match(source, /textOverflow: "ellipsis"/);
  assert.match(source, /color-mix\(in srgb, \$\{pinColorStyle\.background\} 18%/);
  assert.doesNotMatch(source, /PinIcon size=\{11\} fill="currentColor"/);
  assert.match(source, /PinIcon size=\{17\}/);
  assert.match(source, /PinIcon size=\{14\}/);
  assert.match(source, /aria-pressed=\{tone === "pin" \|\| tone === "topPin" \? pressed : undefined\}/);
  assert.doesNotMatch(source, /paddingRight: !isMobile \? DESKTOP_SESSION_ACTIONS_WIDTH \+ 8 : 0/);
  // 悬停或 ⋯ 菜单打开时才露出操作；选中行不常驻按钮，标题不被挤短。
  assert.match(source, /const showActions = !isMobile && \(hovered \|\| menuOpen\)/);
  // 容器只做底衬，命中交给按钮：hover 时不能整条盖住标题（点标题会误触删除）。
  assert.match(source, /pointerEvents: "none"/);
  assert.match(source, /pointerEvents: "auto"/);
});


test("选中态是内缩圆角浅蓝块；移动端行底不透明，左滑按钮未滑开时不画", () => {
  assert.match(source, /borderRadius: 7,/);
  assert.doesNotMatch(source, /borderLeft: mutations\.confirmDelete/);
  // 深色主题的选中色是半透明：移动端叠在不透明底色上，否则会透出下面的滑动按钮。
  assert.match(source, /linear-gradient\(var\(--session-selected-bg\), var\(--session-selected-bg\)\) var\(--bg\)/);
  assert.match(source, /visibility: revealed \? "visible" : "hidden"/);
  assert.match(source, /revealed=\{swipeOpen \|\| swipe\.dragging \|\| swipe\.offset !== 0\}/);
});

test("prefills rename with the displayed title and exposes the desktop context menu", () => {
  assert.match(source, /const displayFirstMessage = parseSkillMessage\(session\.firstMessage\)\?\.displayText/);
  assert.match(mutationSource, /setRenameValue\(title\)/);
  assert.match(source, /dispatchSessionRowContextMenu\(/);
  assert.match(source, /onContextMenu=\{isMobile \|\| mutations\.confirmDelete \|\| mutations\.renaming \|\| showPinColorPicker \? undefined : handleContextMenu\}/);
});

test("运行圆环用静态 SVG 配合外层 CSS 旋转，并尊重减少动态效果偏好", async () => {
  const runningIndicator = source.slice(source.indexOf("function RunningSessionIndicator()"), source.indexOf("function AwaitingInputSessionIndicator()"));
  const unreadIndicator = source.slice(source.indexOf("function UnreadSessionIndicator()"), source.indexOf("function SessionDeleteConfirm("));
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(runningIndicator, /role="img"[^>]*aria-label=\{t\("sidebar\.agentRunning"\)\}/);
  assert.match(runningIndicator, /<span className="session-running-spinner" aria-hidden="true">\s*<svg/);
  assert.doesNotMatch(runningIndicator, /<animate|repeatCount=/);
  assert.match(css, /\.session-running-indicator\s*\{[^}]*color: var\(--ansi-blue\);/);
  // 完整首尾帧固定旋转起点；动画只施加在 HTML 外层，SVG 内部不逐帧布局。
  assert.match(css, /@keyframes session-running-spin\s*\{\s*from\s*\{\s*transform: rotate\(0turn\);\s*\}\s*to\s*\{\s*transform: rotate\(1turn\);\s*\}\s*\}/);
  assert.match(css, /\.session-running-spinner,\s*\.session-running-spinner > svg\s*\{\s*display: block;/);
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.session-running-spinner\s*\{\s*will-change: transform;\s*animation: session-running-spin \.8s linear infinite;/);
  assert.doesNotMatch(unreadIndicator, /<animate|repeatCount=|session-running-spinner/);
});

test("停在扩展对话框上的运行用琥珀色呼吸圆点替换运行动画", () => {
  const awaitingSource = source.slice(source.indexOf("function AwaitingInputSessionIndicator()"), source.indexOf("function UnreadSessionIndicator()"));
  assert.match(awaitingSource, /title=\{t\("sidebar\.awaitingInput"\)\}/);
  assert.match(awaitingSource, /color: "#d97706"/);
  assert.match(awaitingSource, /<animate attributeName="opacity"[^>]*dur="1\.6s"[^>]*repeatCount="indefinite"/);
  // 仍是运行中的行：只替换指示器，其余运行态行为不变。
  assert.match(source, /if \(isRunning && isAwaitingInput\) return <BackgroundCommandBadge count=\{backgroundCommands\}><AwaitingInputSessionIndicator \/><\/BackgroundCommandBadge>;\s*if \(isRunning\) return <BackgroundCommandBadge count=\{backgroundCommands\}><RunningSessionIndicator \/><\/BackgroundCommandBadge>;/);
});

test("后台命令与定时任务与运行中分开显示，优先级固定", () => {
  // 运行状态移到行首（模型图标前面）后仍排在其他状态之前，这里从它开始切。
  const indicator = source.slice(source.indexOf("function SessionRunIndicator("), source.indexOf("function UnreadSessionIndicator()"));
  const order = ["isRunning && isAwaitingInput", "if (isRunning)", "backgroundCommands > 0", "if (isUnread)", "nextScheduledTaskAt !== null"].map((needle) => indicator.indexOf(needle));
  assert.ok(order.every((index) => index >= 0), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);

  const command = source.slice(source.indexOf("function BackgroundCommandSessionIndicator("), source.indexOf("function BackgroundCommandBadge("));
  assert.match(command, /color: "var\(--text-muted\)"/);
  assert.match(command, /strokeDasharray/);
  assert.match(command, /dur="2\.6s"/);
  assert.doesNotMatch(command, /var\(--accent\)/);

  const scheduled = source.slice(source.indexOf("function ScheduledTaskSessionIndicator("), source.indexOf("function formatScheduledTime("));
  assert.doesNotMatch(scheduled, /<animate|repeatCount=/);
});

test("桌面端带修饰键或中键点击会话行时在新标签页打开", () => {
  assert.match(source, /import \{ isPlainActivation, sessionDeepLink \} from "@\/lib\/session-links";/);
  assert.match(source, /if \(!isMobile && !session\.transient && !isPlainActivation\(event\)\) \{\s*event\.preventDefault\(\);\s*openInNewTab\(\);/);
  assert.match(source, /if \(event\.button !== 1 \|\| isMobile \|\| session\.transient/);
  assert.match(source, /window\.open\(new URL\(sessionDeepLink\(session\.id\), window\.location\.href\)\.toString\(\), "_blank", "noopener"\)/);
  assert.match(source, /onAuxClick=\{handleRowAuxClick\}/);
});
