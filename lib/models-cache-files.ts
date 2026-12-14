import { stat } from "node:fs/promises";
import { join } from "node:path";
import { invalidateModelsCache } from "./models-cache";

/** 只检查文件元数据，不读取登录凭据，也不触发远程目录刷新。 */
async function fileVersion(path: string): Promise<string> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

export function createModelsCacheFileGuard(invalidate = invalidateModelsCache) {
  let globalVersion: string | undefined;
  const projects = new Map<string, string>();

  return async (agentDir: string, cwd: string): Promise<void> => {
    const [globalFiles, projectVersion] = await Promise.all([
      Promise.all([
        "settings.json",
        "models.json",
        "models-store.json",
        "auth.json",
        "pi-web-model-capabilities.json",
      ].map((name) => fileVersion(join(agentDir, name)))),
      fileVersion(join(cwd, ".pi", "settings.json")),
    ]);
    const nextGlobalVersion = JSON.stringify([agentDir, ...globalFiles]);
    // 首次检查也清掉可能由热更新前模块留下的缓存，建立可靠基线。
    if (globalVersion !== nextGlobalVersion) {
      invalidate();
      globalVersion = nextGlobalVersion;
      projects.clear();
    } else if (projects.get(cwd) !== projectVersion) {
      invalidate(cwd);
    }
    projects.delete(cwd);
    projects.set(cwd, projectVersion);
    // 与模型缓存容量一致，避免浏览过的目录一直占用内存。
    if (projects.size > 32) projects.delete(projects.keys().next().value!);
  };
}
