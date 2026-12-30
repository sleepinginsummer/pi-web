import { codeFencePattern, leavesListItem, listItemFencePattern } from "./markdown-fence";

/**
 * 流式 markdown 分块器。
 *
 * 流式输出期间累积文本每一帧都会变化，如果每帧都重新解析整篇文本，单帧成本随回答
 * 长度线性增长（10KB 正文约 30ms），主线程被占满，输入框按键要排队几十毫秒。
 * 这里把累积文本切成「已经稳定、可以整块缓存」的前缀块和「仍在增长」的尾部，
 * 调用方只需要重新解析尾部。
 *
 * 切点只取顶层空行处，并避开解析结果会依赖后续文本或跨行结构的位置：
 * 未闭合的代码围栏、原样 HTML 块、HTML 注释、`$$` 数学块、列表与引用的续行、
 * 引用式链接和脚注定义。因此块内解析结果与整篇解析一致；流式期间只允许极少数
 * 结构（还没流到定义的引用式链接、脚注）短暂不一致，`message_end` 的整篇渲染
 * 是最终结果。
 */

export interface StreamingMarkdownFence {
  /** 围栏行上的 info string，例如 `ts`、`mermaid`；没有语言时为空字符串。 */
  info: string;
  /** 围栏行之后已经收到的内容，保留原始换行。 */
  code: string;
  /** 围栏行开头到文末的原始切片，用于校验切分不丢字符。 */
  raw: string;
}

export interface StreamingMarkdownSplit {
  /** 已经稳定、可以整体缓存的完整块，按顺序拼接等于 `source` 的已冻结前缀。 */
  blocks: string[];
  /** 仍在增长、每帧需要重新解析的 markdown 尾部。 */
  tail: string;
  /** 尾部里尚未闭合的代码围栏；有值时 `tail` 只包含围栏之前的部分。 */
  openFence: StreamingMarkdownFence | null;
}

/** 原样文本 HTML 块：内部按原文保留，不能在其中切分。 */
const RAW_TEXT_TAG_PATTERN = /^ {0,3}<(script|pre|style|textarea|title|xmp|noembed|noframes|noscript|plaintext)\b/i;
const BLANK_LINE_PATTERN = /^[ \t]*$/;
/** 归一化后的展示数学块独占一行，和代码围栏一样需要成对出现。 */
const MATH_FENCE_PATTERN = /^ {0,3}\$\$[ \t]*$/;
// 定义在引用或列表内仍对整篇有效。每层只消费自己标记后的空白，避免嵌套时重复回溯。
const DEFINITION_PATTERN = /^ {0,3}(?:>[ \t]{0,4}|(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})*\[[^\]]+\]:/;
/** 列表项、引用行：它们的前后空行属于容器内部，不能作为切点。 */
const LIST_MARKER_PATTERN = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;

/**
 * 跨行结构状态。空行是否能作为切点、当前行属于哪个结构都由它决定；
 * 同一时刻最多只有一个结构打开，所以用互斥联合而不是并列的布尔量。
 */
type BlockStructure =
  | { kind: "fence"; marker: string; size: number; indent: number; openOffset: number; contentOffset: number; info: string }
  | { kind: "rawText"; tag: string }
  | { kind: "comment" }
  | { kind: "math" }
  | null;

interface ScanState {
  offset: number;
  blockStart: number;
  blocks: string[];
  hasDefinition: boolean;
  inList: boolean;
  lastNonBlank: string | null;
  blankRunEnd: number;
  structure: BlockStructure;
}

function initialScan(): ScanState {
  return { offset: 0, blockStart: 0, blocks: [], hasDefinition: false, inList: false,
    lastNonBlank: null, blankRunEnd: -1, structure: null };
}

function isFenceClosing(line: string, fence: { marker: string; size: number }): boolean {
  const match = codeFencePattern.exec(line);
  if (!match) return false;
  const marker = match[1];
  if (marker[0] !== fence.marker || marker.length < fence.size) return false;
  return line.slice(match[0].length).trim() === "";
}

/**
 * 判断空行两侧的两个非空行能否作为切点。保守优先：拿不准就返回 false，
 * 切分不足只会保留一点成本，切错会让渲染结果与整篇解析不一致。
 */
function isSafeCut(previous: string | null, next: string, lastLine: boolean): boolean {
  if (previous === null) return false;
  // 前一行缩进说明它可能是列表项、引用或缩进代码的续行。
  if (/^[ \t]/.test(previous)) return false;
  if (previous.startsWith(">") || LIST_MARKER_PATTERN.test(previous)) return false;
  // 后一行缩进说明它可能继续前面打开的容器。
  if (/^[ \t]/.test(next)) return false;
  if (next.startsWith(">") || LIST_MARKER_PATTERN.test(next)) return false;
  // 只有尚未换行的 1–9 位数字还能长成有序列表标记。
  if (lastLine && /^\d{1,9}$/.test(next)) return false;
  return true;
}

/** 在顶层行上尝试开启一个新结构；没有匹配时返回 null。 */
function openStructure(line: string, lineStart: number, nextLineStart: number): BlockStructure {
  const indent = listItemFencePattern.exec(line)?.[1].length ?? 0;
  const fenceLine = line.slice(indent);
  const fenceOpen = codeFencePattern.exec(fenceLine);
  if (fenceOpen) {
    return {
      kind: "fence",
      indent,
      marker: fenceOpen[1][0],
      size: fenceOpen[1].length,
      openOffset: lineStart,
      contentOffset: nextLineStart,
      info: fenceLine.slice(fenceOpen[0].length).trim(),
    };
  }

  const rawTextOpen = RAW_TEXT_TAG_PATTERN.exec(line);
  if (rawTextOpen) {
    const tag = rawTextOpen[1].toLowerCase();
    const remainder = line.slice(rawTextOpen.index + rawTextOpen[0].length);
    // 同一行内已经闭合的标签不进入原样块。
    if (!new RegExp(`</${tag}\\s*>`, "i").test(remainder)) return { kind: "rawText", tag };
    return null;
  }

  if (line.includes("<!--") && !line.includes("-->")) return { kind: "comment" };
  if (MATH_FENCE_PATTERN.test(line)) return { kind: "math" };
  return null;
}

/** 行级别的结构推进：结构内部只判断是否退出，顶层行则尝试开启新结构。 */
function advanceStructure(
  structure: BlockStructure,
  line: string,
  lineStart: number,
  nextLineStart: number,
): BlockStructure {
  if (structure) {
    switch (structure.kind) {
      case "rawText":
        return new RegExp(`</${structure.tag}\\s*>`, "i").test(line) ? null : structure;
      case "comment":
        return line.includes("-->") ? null : structure;
      case "fence":
        return isFenceClosing(line.slice(structure.indent), structure) ? null : structure;
      case "math":
        return MATH_FENCE_PATTERN.test(line) ? null : structure;
    }
  }
  return openStructure(line, lineStart, nextLineStart);
}

// 只缓存已换行的行。最后一行可能从普通文字变成定义、闭栏或列表标记，
// 在临时副本上扫描，下一帧从这一行开头重新判断。
function scanLines(source: string, state: ScanState, end: number, partial: boolean, preview?: ScanState): ScanState {
  let { hasDefinition, inList, structure, lastNonBlank, blankRunEnd, blockStart, offset } = state;
  const added: string[] = [];
  while (offset < end) {
    const lineStart = offset;
    const lineEnd = partial ? end : source.indexOf("\n", offset);
    const line = source.slice(offset, lineEnd > offset && source[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd);
    const nextLineStart = partial ? end : lineEnd + 1;
    offset = nextLineStart;

    if (BLANK_LINE_PATTERN.test(line)) {
      // 结构内部的空行不构成切点，也不能沿用结构之前挂起的候选。
      blankRunEnd = structure ? -1 : nextLineStart;
      continue;
    }

    // 非空行：先用进入本行之前的状态判定挂起的空行段，再推进结构状态，
    // 这样「空行 + 围栏开启行」这种边界仍然可以切分。
    if (blankRunEnd >= 0) {
      if (!hasDefinition && !structure && isSafeCut(lastNonBlank, line, partial)) {
        added.push(source.slice(blockStart, blankRunEnd));
        blockStart = blankRunEnd;
      }
      blankRunEnd = -1;
    }

    // 退缩进结束列表围栏时，当前行已属于栏外，也可能是定义。
    if (structure?.kind === "fence" && leavesListItem(line, structure.indent)) structure = null;
    if (!structure && !hasDefinition) {
      // 列表续行可能缩进超过三格。只在列表中去掉缩进，保留顶层缩进代码。
      if (LIST_MARKER_PATTERN.test(line)) inList = true;
      else if (!/^[ \t]/.test(line)) inList = false;
      if (line.includes("]:") && DEFINITION_PATTERN.test(inList ? line.trimStart() : line)) hasDefinition = true;
    }
    structure = advanceStructure(structure, line, lineStart, nextLineStart);
    lastNonBlank = line;
  }

  // 追加时最多只有上次的半行需要重新确认切点。相同的末尾切点意味着
  // 整个前缀都没有变化，避免每帧复制块数组或重新创建 React 元素。
  if (hasDefinition) blockStart = 0;
  let blocks = state.blocks;
  if (preview?.blockStart === blockStart) blocks = preview.blocks;
  else if (hasDefinition) blocks = [];
  else if (added.length) blocks = blocks.concat(added);
  return { offset, blockStart, blocks, hasDefinition, inList, structure, lastNonBlank, blankRunEnd };
}

function assembleSplit(source: string, scan: ScanState): StreamingMarkdownSplit {
  const { blocks, blockStart } = scan;

  // 未闭合围栏交给调用方按纯文本渲染：围栏内容每帧都在变，重新解析整段代码
  // 既慢又没必要（闭合后它会成为稳定的普通块）。
  const { structure } = scan;
  // 列表中的围栏由完整 Markdown 解析器处理，单独抽出会破坏列表结构。
  if (structure?.kind === "fence" && structure.indent === 0 && structure.openOffset >= blockStart) {
    return {
      blocks,
      tail: source.slice(blockStart, structure.openOffset),
      openFence: {
        info: structure.info,
        code: source.slice(structure.contentOffset),
        raw: source.slice(structure.openOffset),
      },
    };
  }

  return { blocks, tail: source.slice(blockStart), openFence: null };
}

/**
 * 把累积 markdown 切成可缓存前缀块和增长尾部。函数是纯函数：同样的输入永远
 * 得到同样的切点。跨段定义出现后会撤销切点，让整篇共享定义。
 */
export function splitStreamingMarkdown(source: string): StreamingMarkdownSplit {
  return createStreamingMarkdownSplitter()(source);
}

// 只共享文首、空行分隔且不会生成可见节点的简单链接定义。交给每块的
// Markdown 解析器自行处理标签归一化、重复定义和 URL 转换。限制前缀长度，
// 其余定义（含脚注、标题、容器内定义）仍由扫描器撤销切点，共享整段解析。
export function leadingLinkDefinitions(source: string): string {
  return /^(?:\[[\w-]{1,999}\]: https?:\/\/[a-zA-Z0-9./_~%?#=&+-]+\r?\n)+\r?\n/.exec(source.slice(0, 1024))?.[0] ?? "";
}

/** 每个流独享。替换、回删和数学归一化改写前缀时丢弃检查点。 */
export function createStreamingMarkdownSplitter() {
  let previous = "";
  let committed = initialScan();
  let preview = committed;
  return (source: string): StreamingMarkdownSplit => {
    const append = source.startsWith(previous);
    if (!append) preview = committed = initialScan();
    const end = source.indexOf("\n", append ? previous.length : 0) < 0
      ? committed.offset : source.lastIndexOf("\n") + 1;
    if (end > committed.offset) committed = scanLines(source, committed, end, false, preview);
    preview = end === source.length ? committed : scanLines(source, committed, source.length, true, preview);
    previous = source;
    return assembleSplit(source, preview);
  };
}
