import { closeSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { FAST_SESSION_STATE } from "./fast-session-setting";
import { SHADOW_MIND_SESSION_STATE } from "./shadow-session-protocol";
import { TOOL_SELECTION_TYPE } from "./session-tool-selection";

/**
 * 会话级 Fork 的截断点与截断源构造。
 *
 * 背景：Fork 通过 SDK 把整份 JSONL 重新投影一遍，400MB 级会话在内存里要占用约 2.9GB，
 * 会把整个 Next.js 进程顶到 V8 堆上限并 abort，连带所有会话一起停。
 *
 * 但压缩之后的会话文件里，绝大部分字节是「已被摘要取代、不再进入模型上下文」的历史：
 * `buildContextEntries()` 的投影只有「最新压缩条目 + 从 firstKeptEntryId 起的保留段 +
 * 压缩之后的条目」。所以 Fork 只需要复制这一段：模型看到的内容与复制整份完全一致，
 * 内存与耗时只跟压缩后的体积有关。
 *
 * 本模块负责：算截断点、挑出要被截掉但必须补写的会话级条目、把截断源写成临时文件，
 * 以及读写首末行/头部这些不需要整份载入的辅助操作。它不启动、不修改任何 AgentSession。
 */

/** 压缩边界：路径上最后一个带 firstKeptEntryId 的 compaction 条目。 */
export interface ForkCut {
  compactionEntryId: string;
  firstKeptEntryId: string;
}

/** Fork 计划：截断点，以及必须从目标分支上取的模型/思考强度设置（原始 JSONL 行）。 */
export interface ForkPlan {
  cut: ForkCut | null;
  /**
   * 分支上压缩边界之前最近的 `model_change` / `thinking_level_change`。
   * `undefined` 表示调用方没提供（退回按文件顺序取），空数组表示这条分支确实没有。
   */
  modelLines?: string[];
}

/** 小于这个体积的会话照旧复制整份：多读一遍文件不划算，也不改变常见会话的行为。 */
export const FORK_TRUNCATE_MIN_BYTES = 32 * 1024 * 1024;

/** 单行上限：压缩摘要和保留段首条可能是大工具结果，超过就不截断，不为改一个字段解析整行。 */
const MAX_REWRITE_LINE_BYTES = 32 * 1024 * 1024;
const MAX_CARRIED_LINE_BYTES = 64 * 1024;
const CHUNK_BYTES = 1024 * 1024;

/**
 * 截断会丢掉压缩之前的所有条目，因此会话级设置要单独补写到新文件头部，
 * 否则新会话会丢掉工具集、模型、思考强度与名称。
 *
 * 这些类型的读取方按「整份文件最后一条」取值，所以按文件顺序补写即可；
 * `model_change` / `thinking_level_change` 是分支级的，必须由调用方按分支给出（见 `forkPlanFor`）。
 */
const FILE_SCOPED_ENTRY_TYPES = ["session_info"] as const;
const FILE_SCOPED_CUSTOM_TYPES = [TOOL_SELECTION_TYPE, SHADOW_MIND_SESSION_STATE, FAST_SESSION_STATE] as const;
/** 分支级设置：调用方没给时仍按文件顺序兜底，避免老调用方丢设置。 */
const BRANCH_SCOPED_ENTRY_TYPES = ["model_change", "thinking_level_change"] as const;

export interface ForkSourceScan {
  /** firstKeptEntryId 指向的那一行原始字节（不带换行）。 */
  firstKeptLine: Buffer;
  /** 该行的起始字节位置；`size - firstKeptOffset` 就是截断后需要复制的体积。 */
  firstKeptOffset: number;
  /** 该行之后第一个字节的位置；从这里按原样复制到文件末尾。 */
  firstKeptLineEnd: number;
  /** 压缩边界之前出现的会话级条目（原始行，按文件顺序，parentId 由写入时重新串）。 */
  carried: { key: string; text: string }[];
}

/**
 * 取分支上最后一个压缩条目。分支顺序是根到叶，从后往前找第一个即可。
 * `firstKeptEntryId` 缺失时返回 null（不改动原有行为）。
 */
export function planForkCut(branch: readonly SessionEntry[]): ForkCut | null {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry.type !== "compaction") continue;
    const kept = (entry as { firstKeptEntryId?: unknown }).firstKeptEntryId;
    if (typeof kept !== "string" || !kept) return null;
    return { compactionEntryId: entry.id, firstKeptEntryId: kept };
  }
  return null;
}

/**
 * 一次算出截断点和分支级的模型/思考强度设置。
 *
 * 模型与思考强度由 `resolveBranchSettings` 沿分支取值，所以不能按文件顺序取：
 * 用户在另一条分支上换过模型再回到这条分支压缩时，按文件顺序会补写出另一条分支的设置。
 * 这里只取目标分支上、压缩边界之前最近的条目；保留段里的设置会原样被复制，不必补写。
 */
export function forkPlanFor(branch: readonly SessionEntry[]): ForkPlan {
  const cut = planForkCut(branch);
  if (!cut) return { cut: null, modelLines: [] };
  const keptIndex = branch.findIndex((entry) => entry.id === cut.firstKeptEntryId);
  const compactionIndex = branch.findIndex((entry) => entry.id === cut.compactionEntryId);
  if (keptIndex < 0 && compactionIndex < 0) return { cut, modelLines: [] };
  const stop = keptIndex >= 0 ? keptIndex : compactionIndex;
  let modelLine: string | undefined;
  let thinkingLine: string | undefined;
  for (let index = 0; index < stop; index += 1) {
    const entry = branch[index];
    if (entry.type === "model_change") modelLine = JSON.stringify(entry);
    else if (entry.type === "thinking_level_change") thinkingLine = JSON.stringify(entry);
  }
  return {
    cut,
    modelLines: [...(modelLine ? [modelLine] : []), ...(thinkingLine ? [thinkingLine] : [])],
  };
}

/** 体积够大、且截断后不超过一半时才值得走截断。 */
export function shouldTruncateFork(sizeBytes: number, retainedBytes: number): boolean {
  return sizeBytes >= FORK_TRUNCATE_MIN_BYTES && retainedBytes * 2 <= sizeBytes;
}

function stripCarriageReturn(line: Buffer): Buffer {
  return line.length > 0 && line[line.length - 1] === 0x0d ? line.subarray(0, line.length - 1) : line;
}

function startsWith(line: Buffer, prefix: Buffer): boolean {
  return line.length >= prefix.length && line.subarray(0, prefix.length).equals(prefix);
}

/** 会话级条目在新文件里的补写键；同一键只保留最后一次出现的条目。 */
function carriedKey(line: Buffer): string | null {
  const head = line.subarray(0, Math.min(line.length, 160));
  for (const type of [...FILE_SCOPED_ENTRY_TYPES, ...BRANCH_SCOPED_ENTRY_TYPES]) {
    if (startsWith(head, Buffer.from(`{"type":"${type}"`, "utf8"))) return type;
  }
  if (!startsWith(head, Buffer.from('{"type":"custom"', "utf8"))) return null;
  const text = head.toString("utf8");
  for (const type of FILE_SCOPED_CUSTOM_TYPES) {
    if (text.includes(`"customType":"${type}"`)) return `custom:${type}`;
  }
  return null;
}

function parseObject(line: Buffer): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line.toString("utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/**
 * 一次顺序扫描定位 firstKeptEntryId 所在行，并收集压缩边界之前的会话级条目。
 * 全程只按行切分字节，不做全量 JSON 解析（普通行不解析，只有命中候选才解析一次）。
 * 返回 null 表示这段历史不适合截断，调用方应退回整份复制。
 */
export function scanForkSource(filePath: string, cut: ForkCut): ForkSourceScan | null {
  const size = statSync(filePath).size;
  const needle = Buffer.from(`"id":"${cut.firstKeptEntryId}"`, "utf8");
  const carried = new Map<string, { key: string; offset: number; text: string }>();
  let firstKeptLine: Buffer | null = null;
  let firstKeptOffset = 0;
  let firstKeptLineEnd = 0;
  let position = 0;

  const handle = (raw: Buffer, offset: number) => {
    const line = stripCarriageReturn(raw);
    if (line.length === 0) return;

    if (firstKeptLine === null && line.length <= MAX_REWRITE_LINE_BYTES && line.includes(needle)) {
      // 候选行才解析一次：确认命中的是条目自身的 id，而不是正文里出现的同样字节。
      const parsed = parseObject(line);
      if (parsed?.id === cut.firstKeptEntryId) {
        firstKeptLine = Buffer.from(line);
        firstKeptOffset = offset;
        firstKeptLineEnd = offset + raw.length + 1;
      }
    }

    // 只有压缩边界之前（会被丢弃）的会话级条目才需要补写；保留段里的条目会原样复制，
    // 再补一份就会产生重复 id，让父子链成环。
    if (firstKeptLine !== null) return;
    const key = carriedKey(line);
    if (!key || line.length > MAX_CARRIED_LINE_BYTES) return;
    carried.set(key, { key, offset, text: line.toString("utf8") });
  };

  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let carry = Buffer.alloc(0);
    let carryOffset = 0;
    let chunkOffset = 0;
    while (position < size) {
      const read = readSync(fd, buffer, 0, CHUNK_BYTES, position);
      if (read <= 0) break;
      position += read;
      const chunk = buffer.subarray(0, read);
      let start = 0;
      if (carry.length > 0) {
        // 只有跨块的那一行才需要拼一次，整块不复制，避免 400MB 级会话产生同等体积的垃圾。
        const newline = chunk.indexOf(0x0a);
        if (newline < 0) {
          carry = Buffer.concat([carry, chunk]);
          chunkOffset += read;
          // 一行就超过改写上限：这段历史不适合截断，交给调用方退回整份复制。
          if (carry.length > MAX_REWRITE_LINE_BYTES) return null;
          continue;
        }
        handle(Buffer.concat([carry, chunk.subarray(0, newline)]), carryOffset);
        carry = Buffer.alloc(0);
        start = newline + 1;
      }
      let cursor = start;
      for (;;) {
        const newline = chunk.indexOf(0x0a, cursor);
        if (newline < 0) break;
        handle(chunk.subarray(cursor, newline), chunkOffset + cursor);
        cursor = newline + 1;
      }
      if (cursor < read) {
        carry = Buffer.from(chunk.subarray(cursor));
        carryOffset = chunkOffset + cursor;
      }
      chunkOffset += read;
    }
    if (carry.length > 0) handle(carry, carryOffset);
  } finally {
    closeSync(fd);
  }

  if (!firstKeptLine) return null;
  // 按字节偏移还原它们在原文件里的先后顺序；同一键只保留最后一次出现的条目。
  const ordered = [...carried.values()].sort((left, right) => left.offset - right.offset);
  return {
    firstKeptLine,
    firstKeptOffset,
    firstKeptLineEnd,
    carried: ordered.map(({ key, text }) => ({ key, text })),
  };
}

/**
 * 把扫描结果写成截断源：源 header + 补写的会话级条目 + 保留段。
 *
 * 压缩条目留在它原来的位置（保留段之后），所以 `firstKeptEntryId` 引用依然有效，
 * 模型上下文与复制整份完全一致；只需要把保留段的首条重新挂到补写链尾。
 *
 * `modelLines` 来自目标分支（`forkPlanFor()`），给了就以它为准：按文件顺序收集到的
 * 模型/思考条目可能属于另一条分支。
 */
export function writeForkTruncatedSource(options: {
  sourceFile: string;
  destinationFile: string;
  headerLine: string;
  scan: ForkSourceScan;
  modelLines?: readonly string[];
}): void {
  const { sourceFile, destinationFile, headerLine, scan, modelLines } = options;
  const size = statSync(sourceFile).size;
  const fileScoped = scan.carried.filter((item) => (
    item.key !== "model_change" && item.key !== "thinking_level_change"
  ));
  const branchScoped = modelLines === undefined
    ? scan.carried.filter((item) => item.key === "model_change" || item.key === "thinking_level_change")
    : modelLines.map((text) => ({ key: "model", text }));

  const fd = openSync(destinationFile, "wx", 0o600);
  const writeAll = (buffer: Buffer) => {
    let offset = 0;
    while (offset < buffer.length) {
      const written = writeSync(fd, buffer, offset, buffer.length - offset);
      if (written <= 0) throw new Error("Failed to write the truncated fork source");
      offset += written;
    }
  };
  try {
    writeAll(Buffer.from(`${headerLine}\n`, "utf8"));
    let headTailId: string | null = null;
    for (const item of [...fileScoped, ...branchScoped]) {
      const entry = parseObject(Buffer.from(item.text, "utf8"));
      if (!entry || typeof entry.id !== "string") continue;
      entry.parentId = headTailId;
      headTailId = entry.id;
      writeAll(Buffer.from(`${JSON.stringify(entry)}\n`, "utf8"));
    }

    const firstKept = parseObject(scan.firstKeptLine);
    if (!firstKept) throw new Error("Unreadable first kept entry");
    firstKept.parentId = headTailId;
    writeAll(Buffer.from(`${JSON.stringify(firstKept)}\n`, "utf8"));

    const reader = openSync(sourceFile, "r");
    try {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      let offset = scan.firstKeptLineEnd;
      while (offset < size) {
        const read = readSync(reader, chunk, 0, Math.min(CHUNK_BYTES, size - offset), offset);
        if (read <= 0) break;
        writeAll(chunk.subarray(0, read));
        offset += read;
      }
    } finally {
      closeSync(reader);
    }
  } finally {
    closeSync(fd);
  }
}

/** 读第一行（会话 header 一定很短）。 */
export function readFirstLineSync(filePath: string): string {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, Math.max(0, read)).toString("utf8");
    const end = text.indexOf("\n");
    return end < 0 ? text : text.slice(0, end);
  } finally {
    closeSync(fd);
  }
}

/**
 * 读取开头若干行（header 与紧随其后的第一条记录）。
 *
 * 必须整行拼好再解码：按块 `toString("utf8")` 会把跨块的中文/emoji 变成替换字符，
 * 而侧聊随后会把读到的内容重新写回文件。
 */
export function readHeadLinesSync(filePath: string, count: number): string[] {
  const size = statSync(filePath).size;
  const fd = openSync(filePath, "r");
  const lines: string[] = [];
  let carry = Buffer.alloc(0);
  let position = 0;
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (lines.length < count && position < size) {
      const read = readSync(fd, chunk, 0, Math.min(chunk.length, size - position), position);
      if (read <= 0) break;
      position += read;
      carry = carry.length === 0 ? Buffer.from(chunk.subarray(0, read)) : Buffer.concat([carry, chunk.subarray(0, read)]);
      let start = 0;
      for (;;) {
        const newline = carry.indexOf(0x0a, start);
        if (newline < 0 || lines.length >= count) break;
        lines.push(stripCarriageReturn(carry.subarray(start, newline)).toString("utf8"));
        start = newline + 1;
      }
      if (start > 0) carry = Buffer.from(carry.subarray(start));
      if (carry.length > MAX_REWRITE_LINE_BYTES) break;
    }
  } finally {
    closeSync(fd);
  }
  if (lines.length < count) throw new Error("Forked session head is too large to rewrite");
  return lines;
}

/**
 * 读最后一行记录（不含文件末尾的换行）。
 *
 * 从尾部倒着按块回读，直到找到这一行的开头，因此末条记录多大都能读对；
 * 固定窗口会把超长末行截断成半条 JSON，让合法文件被当成损坏。
 */
export function readLastLineSync(filePath: string): string {
  const size = statSync(filePath).size;
  const fd = openSync(filePath, "r");
  let buffer = Buffer.alloc(0);
  let position = size;
  let window = 64 * 1024;
  try {
    while (position > 0) {
      const readSize = Math.min(window, position);
      position -= readSize;
      const chunk = Buffer.allocUnsafe(readSize);
      const read = readSync(fd, chunk, 0, readSize, position);
      if (read <= 0) break;
      buffer = Buffer.concat([chunk.subarray(0, read), buffer]);
      // 每次把窗口放大一倍：超长末行的回读次数是 O(log n)，不会退化成反复拼接。
      window = Math.min(window * 2, MAX_REWRITE_LINE_BYTES);
      // 先去掉文件末尾的换行，再找上一行的分隔符。
      const end = buffer.length > 0 && buffer[buffer.length - 1] === 0x0a ? buffer.length - 1 : buffer.length;
      const newline = buffer.lastIndexOf(0x0a, end - 1);
      if (newline >= 0) return stripCarriageReturn(buffer.subarray(newline + 1, end)).toString("utf8");
      if (buffer.length > MAX_REWRITE_LINE_BYTES) throw new Error("Session file has an oversized last line");
    }
  } finally {
    closeSync(fd);
  }
  return stripCarriageReturn(buffer.subarray(0, buffer.length > 0 && buffer[buffer.length - 1] === 0x0a ? buffer.length - 1 : buffer.length)).toString("utf8");
}

/**
 * 改写文件开头若干行，其余字节原样复制。
 * 侧聊要把元数据插到 header 之后，并把第一条记录重新挂到元数据下；截断源发布后也要把
 * `parentSession` 指回真正的源会话。两种都是「换头不换身」，都不需要把整份读进内存。
 */
export function rewriteFileHeadSync(filePath: string, dropLines: number, lines: string[]): void {
  const size = statSync(filePath).size;
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.rewrite`);
  const fd = openSync(tempPath, "wx", 0o600);
  const writeAll = (buffer: Buffer) => {
    let written = 0;
    while (written < buffer.length) {
      const count = writeSync(fd, buffer, written, buffer.length - written);
      if (count <= 0) throw new Error("Failed to rewrite the session head");
      written += count;
    }
  };
  try {
    writeAll(Buffer.from(lines.map((line) => `${line}\n`).join(""), "utf8"));

    const reader = openSync(filePath, "r");
    try {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      // 先跳过头部的 dropLines 行。
      let position = 0;
      let skipped = 0;
      while (skipped < dropLines && position < size) {
        const read = readSync(reader, chunk, 0, Math.min(CHUNK_BYTES, size - position), position);
        if (read <= 0) break;
        let cursor = 0;
        while (skipped < dropLines && cursor < read) {
          if (chunk[cursor] === 0x0a) skipped += 1;
          cursor += 1;
        }
        position += cursor;
      }
      while (position < size) {
        const read = readSync(reader, chunk, 0, Math.min(CHUNK_BYTES, size - position), position);
        if (read <= 0) break;
        writeAll(chunk.subarray(0, read));
        position += read;
      }
    } finally {
      closeSync(reader);
    }
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(tempPath); } catch { /* 已不存在 */ }
    throw error;
  }
  closeSync(fd);
  renameSync(tempPath, filePath);
}

/** 改写文件第一行，其余字节原样复制。 */
export function rewriteFirstLineSync(filePath: string, firstLine: string): void {
  rewriteFileHeadSync(filePath, 1, [firstLine]);
}
