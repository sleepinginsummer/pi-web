import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const processSource = await readFile(new URL("./ProcessDetailsGroup.tsx", import.meta.url), "utf8");
const { buildMessageRenderGroups } = await createJiti(import.meta.url).import("../lib/message-render-groups.ts");

test("历史页从轮次中途开始时仍将前缀处理消息分为一组", () => {
  const messages = [{ role: "assistant" }, { role: "toolResult" }, { role: "assistant" }, { role: "user" }, { role: "assistant" }];
  const { groups } = buildMessageRenderGroups(messages, {
    isAnchor: (message) => message.role === "user",
    findFinalAssistantIndex: (items, start, end) => {
      for (let index = end - 1; index > start; index--) if (items[index].role === "assistant") return index;
      return -1;
    },
    busy: false, lastAnchorIndex: 3,
  });
  assert.deepEqual(groups.map(({ start, end, finalAssistantIdx }) => [start, end, finalAssistantIdx]), [[0, 3, 2], [3, 5, 4]]);
  assert.match(source, /const processStart = hasAnchor \? start \+ 1 : start/);
  assert.match(source, /if \(hasAnchor && !options\.skipAnchor\) nodes\.push\(renderMessage\(start\)\)/);
});

test("过程详情一律默认折叠，折叠态不再预览最近几条", () => {
  assert.match(processSource, /const \[expanded, setExpanded\] = useState\(defaultExpanded\)/);
  // 折叠态只有折叠行；运行中的最后一段另外预览最新几条（livePreview），不在折叠态铺开最近三条。
  assert.doesNotMatch(source, /renderFoldPreview/);
  assert.doesNotMatch(source, /showsRecentWhenFolded/);
  // 过程段覆盖整组：没有最终回答时全部折叠，有答复时答复之后的工具链也算过程。
  assert.match(source, /const processEnd = end - 1;/);
  // 最终回答按原位置插回，答复之后的工具链仍进折叠段。
  assert.match(source, /if \(finalAnswerMessage && segStart > finalAssistantIdx\) renderFinalAnswer\(\);/);
  // 不再按「有没有答复」决定整组展开（#906 的正文由折叠预览兜住）。
  assert.doesNotMatch(source, /defaultExpanded=\{!/);
});

test("运行中与已结束一样逐段折叠，只在最后一段的折叠行下预览最新三条", () => {
  assert.match(source, /const LIVE_PROCESS_ITEM_LIMIT = 3/);
  // 运行中的组不再整段折成一条「较早的 N 条处理记录」，照常按段画折叠行。
  assert.doesNotMatch(source, /LiveProcessDetailsGroup/);
  assert.doesNotMatch(source, /earlierProcessItems/);
  assert.match(source, /const livePreview = \(\(\) => \{/);
  assert.match(source, /const preview = buildRecentItemWindow\(counts, LIVE_PROCESS_ITEM_LIMIT\)/);
  assert.match(source, /renderRecent=\{previewOffsets \? renderProcessPreview : undefined\}/);
  assert.match(source, /hiddenProcessBlockCount: previewOffsets\?\.\[entryIndex\] \?\? 0/);
  // 流式回复跟在整轮之后自己画，不再与预览抢名额。
  assert.match(source, /const streamingReply = isLiveTail \? renderStreamingMessage\(\) : null/);
});

test("模型行与页脚只留在最终回答上，过程消息只收紧间距", () => {
  // 一轮里每条 assistant 消息都画模型名和时间，会在两张工具卡之间多出两行和 16px 下边距。
  assert.match(source, /const lastBodySegmentIdx = finalAnswerMessage \|\| isLiveTail/);
  assert.match(source, /showModelLine: segIdx === lastBodySegmentIdx/);
  assert.match(source, /showFooter: segIdx === lastBodySegmentIdx/);
  assert.match(source, /tightGap: segIdx !== lastBodySegmentIdx/);
  // 最终回答：一条模型行 + 一条页脚。
  assert.match(source, /showModelLine: true,\s*\n\s*showFooter: true,/);
  // 过程详情与运行中预览都不画模型行和页脚。
  const processCalls = source.match(/keyPrefix: `process-\$\{seg\.keySuffix\}`[^;]*showModelLine: false[^;]*showFooter: false[^;]*tightGap: true/g) ?? [];
  assert.equal(processCalls.length, 1, "普通过程消息不发模型行和页脚");
  assert.match(source, /keyPrefix: `process-preview-\$\{seg\.keySuffix\}-[\s\S]{0,700}?showModelLine: false,[\s\S]{0,80}?showFooter: false,[\s\S]{0,80}?tightGap: true/);
});


test("正文段落把一轮的过程详情切成多段，各自折叠、各自计数", () => {
  // 长对话里连着几十步工具调用会被中间几段正文分隔开：整轮做成一个折叠组会把正文埋掉，
  // 所以每段过程详情自带条数和耗时，并各自保留一条可点击的折叠竖条。
  assert.match(source, /const isBody = isAssistantBodyBlock\(blocks\[cursor\]\)/);
  assert.match(source, /const flushBucket = \(\) => \{/);
  assert.match(source, /kind: "body"/);
  assert.match(source, /messageCount=\{seg\.messageCount\}/);
  assert.match(source, /toolCallCount=\{seg\.toolCallCount\}/);
  assert.ok(!source.includes("durationMs={isLastProcessGroup ? turnDurationMs : undefined}"));
  assert.ok(source.includes("turnDurationMs,\n                    recoverTruncation:"), "整轮耗时交给最终回答页脚");
  assert.match(processSource, /collapse-rail-btn/);
  // 折叠竖条在长内容里点一下就收起，并把已经滚出视口的组顶回来。
  assert.match(processSource, /scrollIntoView\(\{ block: "nearest" \}\)/);
});
