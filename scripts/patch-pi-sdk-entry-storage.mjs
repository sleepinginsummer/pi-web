import { readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { patchPiSdkEntryStorage, patchPiSdkEntryStatistics } from "../lib/pi-sdk-entry-storage-patch.mjs";

// 存储生命周期和 AgentSession 统计循环均已对照 1.10.0 复核，升级时必须重新审核。
const reviewed = new Set(["1.10.0"]);
const root = dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (!reviewed.has(version)) throw new Error("Unsupported Pi SDK entry storage version: " + version);
// 先验证两份源码，再写任何文件，避免结构不匹配时留下半套补丁。
const patches = [
  { file: "session-manager.js", patch: patchPiSdkEntryStorage },
  { file: "agent-session.js", patch: patchPiSdkEntryStatistics },
].map(({ file, patch }) => {
  const target = join(root, "dist/core", file);
  return { target, ...patch(readFileSync(target, "utf8")) };
});
for (const result of patches) {
  if (result.status === "patched") {
    const temporary = result.target + ".pi-web-entry-storage-tmp";
    try {
      writeFileSync(temporary, result.source, { encoding: "utf8", flag: "wx" });
      renameSync(temporary, result.target);
    } finally {
      try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  console.log("[pi-web] SDK " + result.target.split(/[\\/]/).at(-1) + " " + result.status);
}
