/**
 * 文件查看器 textarea 编辑器（ADR 0009）中不依赖 DOM 的部分：
 * 初始文本，以及 Tab / Shift+Tab 的缩进与取消缩进。
 */

/**
 * 编辑器起始文本：查看器解码出的内容去掉 BOM 并把 CRLF 转为 LF，
 * 这正是 textarea 的值；保存时再按磁盘上的文件写回 BOM 与换行。
 */
export function editableText(content: string): string {
  return content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
}

/**
 * Tab 插入的缩进单位：文件中以 Tab 开头的行多于以空格开头的行时用 Tab；
 * 否则取出现过的两个及以上前导空格中的最窄宽度（单个空格通常是对齐，
 * 例如块注释里的 ` * `）；都没有时用两个空格。
 */
export function detectIndentUnit(text: string): string {
  let tabLines = 0;
  let spaceLines = 0;
  let narrowest = Infinity;
  for (const line of text.split("\n")) {
    if (line.startsWith("\t")) {
      tabLines++;
      continue;
    }
    const spaces = line.length - line.trimStart().length;
    if (spaces === 0 || spaces === line.length) continue;
    const run = line.match(/^ +/)?.[0].length ?? 0;
    if (run === 0) continue;
    spaceLines++;
    if (run >= 2) narrowest = Math.min(narrowest, run);
  }
  if (tabLines > spaceLines) return "\t";
  return " ".repeat(Number.isFinite(narrowest) ? Math.min(narrowest, 8) : 2);
}

/** textarea 中的一次替换及替换后的选区。 */
export interface TextareaEdit {
  start: number;
  end: number;
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

function outdentLine(line: string, unit: string): string {
  if (line.startsWith(unit)) return line.slice(unit.length);
  if (line.startsWith("\t")) return line.slice(1);
  const width = unit === "\t" ? 4 : unit.length;
  const run = line.match(/^ */)?.[0].length ?? 0;
  return line.slice(Math.min(run, width));
}

/**
 * 在给定选区下 Tab（`outdent` 为 false）或 Shift+Tab 对 `value` 的修改。
 * 单行内 Tab 用缩进单位替换选区；跨多行 Tab，以及任意位置 Shift+Tab，
 * 对选中的每一行缩进或取消缩进，空行保持不变。没有变化时返回 null。
 */
export function indentEdit(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  unit: string,
  outdent: boolean,
): TextareaEdit | null {
  const selected = value.slice(selectionStart, selectionEnd);
  if (!outdent && !selected.includes("\n")) {
    const caret = selectionStart + unit.length;
    return { start: selectionStart, end: selectionEnd, text: unit, selectionStart: caret, selectionEnd: caret };
  }

  const blockStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
  // 选区刚好结束在下一行行首时，不包含那一行。
  const lastIncluded = selectionEnd > selectionStart && value[selectionEnd - 1] === "\n"
    ? selectionEnd - 1
    : selectionEnd;
  const nextBreak = value.indexOf("\n", lastIncluded);
  const blockEnd = nextBreak === -1 ? value.length : nextBreak;
  const lines = value.slice(blockStart, blockEnd).split("\n");
  const changed = lines.map((line) => {
    if (outdent) return outdentLine(line, unit);
    return line.length === 0 ? line : unit + line;
  });
  const text = changed.join("\n");
  if (text === value.slice(blockStart, blockEnd)) return null;

  // 选区保持它在文本中的相对位置：首行变化带动选区起点（不越过行首），
  // 整体变化带动选区终点。
  const firstDelta = changed[0].length - lines[0].length;
  const totalDelta = text.length - (blockEnd - blockStart);
  const nextStart = Math.max(blockStart, selectionStart + firstDelta);
  const nextEnd = selectionStart === selectionEnd
    ? nextStart
    : Math.max(nextStart, selectionEnd + totalDelta);
  return { start: blockStart, end: blockEnd, text, selectionStart: nextStart, selectionEnd: nextEnd };
}
