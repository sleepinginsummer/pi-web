import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const followSource = await readFile(new URL("../hooks/useChatScrollFollow.ts", import.meta.url), "utf8");

test("前插历史后在绘制前恢复滚动位置，并在加载期间跟随读者滚动（#2046）", () => {
  const restore = source.slice(
    source.indexOf("  // 前插历史（更多消息/更早虚拟窗口）后恢复滚动位置"),
    source.indexOf("  // 历史页还在加载时持续跟随读者自己的滚动"),
  );
  assert.match(restore, /useLayoutEffect\(\(\) => \{/);
  assert.doesNotMatch(restore, /useEffect\(\(\) => \{/);
  assert.match(restore, /container\.scrollTop = restoreScrollTop\(container\.scrollHeight, prevScrollDistanceRef\.current\)/);

  const track = source.slice(
    source.indexOf("  // 历史页还在加载时持续跟随读者自己的滚动"),
    source.indexOf("  // Push session stats up to AppShell"),
  );
  assert.match(track, /if \(prevScrollDistanceRef\.current === null\) return;/);
  assert.match(track, /prevScrollDistanceRef\.current = captureScrollDistance\(container\.scrollHeight, container\.scrollTop\)/);
  assert.match(track, /container\.addEventListener\("scroll", track, \{ passive: true \}\);/);
  assert.match(track, /\}, \[sentinel, scrollContainerRef, session\?\.id\]\);/);
});

test("跳回最新时立即重新接上流式跟随，平滑滚动中回复增长也不脱钩（#1954）", () => {
  const scrollToLatest = followSource.slice(
    followSource.indexOf("  const scrollToLatest = useCallback"),
    followSource.indexOf("  // 打开会话、切回离开时位于底部的会话都直接停在末尾"),
  );
  assert.match(scrollToLatest, /beginProgrammaticScroll\(\);[\s\S]*?markNearBottom\(\);[\s\S]*?container\.scrollTo\(/);
});
