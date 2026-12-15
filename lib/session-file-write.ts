import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";

/** Pi 1.8 起直到首条对话才创建目录。首条命令和子代理需要提前落盘，只允许创建新文件。 */
export function writeUnflushedSession(
  manager: Pick<SessionManager, "getHeader" | "getEntries">,
  sessionFile: string,
): boolean {
  const header = manager.getHeader();
  if (!header) return false;
  const content = [header, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  mkdirSync(dirname(sessionFile), { recursive: true, mode: 0o700 });
  writeFileSync(sessionFile, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
  return true;
}
