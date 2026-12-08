import { resolveLocalFileHref, resolveLocalFilePath } from "./file-links";
import type { AgentMessage, AssistantContentBlock, ToolResultMessage } from "./types";

interface ShellToken {
  value: string;
  operator: boolean;
  quoted?: boolean;
}

/**
 * 仅解析这里需要的 POSIX 字面量，不执行命令或展开变量。
 * 复杂语法直接拒绝，避免把字符串、条件分支或 heredoc 正文误认成写入。
 */
function tokenizeHeader(header: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let i = 0;
  while (i < header.length) {
    if (/\s/.test(header[i])) { i++; continue; }
    if (header[i] === "#") break;
    const operator = /^(?:<<-|<<|&&|>)/.exec(header.slice(i))?.[0];
    if (operator) {
      tokens.push({ value: operator, operator: true });
      i += operator.length;
      continue;
    }
    let value = "";
    let quoted = false;
    while (i < header.length && !/[\s<>&]/.test(header[i])) {
      const char = header[i++];
      if (char === "'" || char === '"') {
        quoted = true;
        const quote = char;
        let closed = false;
        while (i < header.length) {
          const next = header[i++];
          if (next === quote) { closed = true; break; }
          if (quote === '"' && (next === "$" || next === "`")) return null;
          if (quote === '"' && next === "\\") {
            const escaped = header[i++];
            if (escaped === undefined) return null;
            value += /["\\$`]/.test(escaped) ? escaped : `\\${escaped}`;
          } else {
            value += next;
          }
        }
        if (!closed) return null;
      } else if (char === "\\") {
        quoted = true;
        if (i === header.length) return null;
        value += header[i++];
      } else {
        if (/[;$`|(){}*?\[\]~!]/.test(char)) return null;
        value += char;
      }
    }
    if (!value) return null;
    tokens.push({ value, operator: false, quoted });
  }
  return tokens;
}

/**
 * 第一版只支持 cat/tee 的单目标 heredoc，及其前面的一个字面量 cd … &&。
 * heredoc 正文只寻找结束标记，绝不递归解析其中看起来像命令的示例。
 * Bash 语义：https://www.gnu.org/software/bash/manual/html_node/Redirections.html
 */
export function extractShellHeredocPaths(command: unknown, cwd?: string): string[] {
  if (typeof command !== "string") return [];
  const lines = command.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => line.trim() && !line.trimStart().startsWith("#"));
  if (headerIndex < 0) return [];
  const tokens = tokenizeHeader(lines[headerIndex]);
  if (!tokens) return [];
  let base = cwd;
  if (tokens[0]?.value === "cd" && !tokens[0].operator) {
    if (!tokens[1] || tokens[1].operator || tokens[1].value.startsWith("-")
      || tokens[2]?.value !== "&&" || !tokens[2].operator) return [];
    base = resolveLocalFilePath(tokens[1].value, cwd) ?? undefined;
    if (!base) return [];
    tokens.splice(0, 3);
  }
  const program = tokens.shift();
  if (!program || program.operator || (program.value !== "cat" && program.value !== "tee")) return [];
  let target: string | undefined;
  let delimiter: string | undefined;
  let quotedDelimiter = false;
  let stripTabs = false;
  let endOptions = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.operator) {
      const next = tokens[++i];
      if (!next || next.operator) return [];
      if (token.value === "<<" || token.value === "<<-") {
        if (delimiter !== undefined) return [];
        delimiter = next.value;
        quotedDelimiter = Boolean(next.quoted);
        stripTabs = token.value === "<<-";
      } else if (token.value === ">" && program.value === "cat" && target === undefined) {
        target = next.value;
      } else {
        return [];
      }
    } else if (token.value === "--" && !endOptions) {
      endOptions = true;
    } else if (program.value === "tee" && target === undefined && (endOptions || !token.value.startsWith("-"))) {
      target = token.value;
    } else {
      return [];
    }
  }
  if (!target || !delimiter) return [];
  let delimiterIndex = -1;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = stripTabs ? lines[i].replace(/^\t+/, "") : lines[i];
    if (line === delimiter) { delimiterIndex = i; break; }
    // 仅未引用 delimiter 会处理反斜杠续行；复杂正文保守跳过。
    if (!quotedDelimiter && line.endsWith("\\")) return [];
  }
  if (delimiterIndex < 0) return [];
  // 工具只提供整个脚本的退出状态。尾随命令可能掩盖写入失败，不能据此授权产物。
  if (lines.slice(delimiterIndex + 1).some((line) => line.trim() && !line.trimStart().startsWith("#"))) return [];
  const resolved = resolveLocalFilePath(target, base);
  return resolved ? [resolved] : [];
}

/** 仅从最终回答的本地链接与行内代码中取候选，排除围栏代码里的命令示例。 */
function finalAnswerPaths(blocks: readonly AssistantContentBlock[], cwd?: string): Set<string> {
  const paths = new Set<string>();
  const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
  let fence: string | undefined;
  const prose = text.split(/\r?\n/).filter((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      return false;
    }
    if (marker) { fence = marker; return false; }
    return true;
  }).join("\n");
  const add = (raw: string) => {
    const resolved = resolveLocalFileHref(raw, cwd);
    if (resolved) paths.add(resolved);
  };
  for (const match of prose.matchAll(/(?<!!)\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+"[^"\n]*")?\s*\)/g)) {
    add(match[1] ?? match[2]);
  }
  for (const match of prose.matchAll(/(`+)([^`\n]+)\1/g)) add(match[2]);
  return paths;
}

/**
 * 按时间顺序联合证据：必须先有成功写入，再由同一轮的最终回答交付。
 * 保存 toolCallId，使调用方仍按实际写入时刻排序；用户新输入或最终回答会清掉候选。
 */
export function collectDeliveredShellPaths(
  messages: readonly AgentMessage[],
  results: Map<string, ToolResultMessage> | undefined,
  cwd?: string,
): Map<string, string[]> {
  const delivered = new Map<string, string[]>();
  const pending = new Map<string, string[]>();
  for (const message of messages) {
    if (message.role === "user") { pending.clear(); continue; }
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== "toolCall" || (block.toolName !== "bash" && !block.toolName.endsWith(".bash"))) continue;
      const result = results?.get(block.toolCallId);
      if (!result || result.isError) continue;
      const paths = extractShellHeredocPaths(block.input?.command, cwd);
      if (paths.length) pending.set(block.toolCallId, paths);
    }
    if (pending.size > 0 && message.stopReason === "stop" && !message.content.some((block) => block.type === "toolCall")) {
      const candidates = finalAnswerPaths(message.content, cwd);
      for (const [id, paths] of pending) {
        const matched = paths.filter((path) => candidates.has(path));
        if (matched.length) delivered.set(id, matched);
      }
      pending.clear();
    }
  }
  return delivered;
}
