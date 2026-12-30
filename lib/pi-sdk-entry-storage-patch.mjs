const MARKER = "pi-web-entry-reference-storage-v1";

// 仅扩展存储边界；保留 SDK 原有的分支、投影、压缩与追加行为。
const API = `    /** ${MARKER}: host-owned cold payload storage. */
    setEntryReferenceAdapter(adapter) {
        this.entryReferenceAdapter = adapter;
    }
    replaceEntryReferences(entries) {
        if (entries.length !== this.fileEntries.length) throw new Error("Entry reference replacement changed history length");
        for (let i = 0; i < entries.length; i++) {
            const before = this.fileEntries[i];
            const after = entries[i];
            for (const key of ["id", "type", "parentId", "timestamp"]) {
                if (before[key] !== after[key]) throw new Error("Entry reference replacement changed history identity");
            }
        }
        const leaf = this.leafId;
        // 1.12 的名称缓存持有旧数组，换成冷存储引用时必须一起释放。
        this.sessionNameCache = undefined;
        this.fileEntries = entries;
        this._buildIndex();
        this.leafId = leaf;
    }
    static openWithPreloadedEntries(path, entries, sessionDir, cwdOverride) {
        const resolvedPath = resolvePath(path);
        const header = entries[0];
        if (header?.type !== "session" || header.version !== CURRENT_SESSION_VERSION) {
            throw new Error("Preloaded entry storage requires the current session format");
        }
        const cwd = cwdOverride ?? getSessionHeaderCwd(header) ?? process.cwd();
        // SDK 1.8 起省略 sessionDir 使用 cwd 的默认目录，不再回落到文件所在目录；
        // 原样交给构造函数，由它统一处理默认目录与自定义目录的等价判定。
        return new SessionManager(cwd, sessionDir, resolvedPath, true, undefined, entries);
    }
`;

const replacements = [
  ["    _setSessionFile(sessionFile, preloadedFileEntries) {", API + "    _setSessionFile(sessionFile, preloadedFileEntries) {"],
  [`    _rewriteFile() {
        if (!this.persist || !this.sessionFile)
            return;`, `    _rewriteFile() {
        if (!this.persist || !this.sessionFile)
            return;
        if (this.entryReferenceAdapter?.rewriteFile) {
            this.entryReferenceAdapter.rewriteFile(this.fileEntries, this.sessionFile);
            return;
        }`],
  [`    _persist(entry) {
        if (!this.persist || !this.sessionFile)
            return;`, `    _persist(entry) {
        if (!this.persist || !this.sessionFile)
            return;
        this.entryReferenceAdapter?.beforePersist?.(this, entry);`],
  [`            this.leafId = previousLeafId;
            throw error;
        }
    }`, `            this.leafId = previousLeafId;
            throw error;
        }
        this.entryReferenceAdapter?.afterAppend?.(this, entry);
    }`],
  [`        this.leafId = branchFromId;
    }
    /**`, `        this.leafId = branchFromId;
        this.entryReferenceAdapter?.afterBranch?.(this);
    }
    /**`],
  [`            this.sessionFile = explicitPath; // preserve explicit path from --session flag
        }
    }
    newSession(options) {`, `            this.sessionFile = explicitPath; // preserve explicit path from --session flag
        }
        this.entryReferenceAdapter?.afterOpen?.(this);
    }
    newSession(options) {`],
  [`        return this.sessionFile;
    }
    _loadEntries(entries, options) {`, `        this.entryReferenceAdapter?.afterOpen?.(this);
        return this.sessionFile;
    }
    _loadEntries(entries, options) {`],
  [`    resetLeaf() {
        this.leafId = null;
    }`, `    resetLeaf() {
        this.leafId = null;
        this.entryReferenceAdapter?.afterBranch?.(this);
    }`],
];

export function patchPiSdkEntryStorage(source) {
  if (source.includes(MARKER)) {
    const legacyFirst = replacements[0][1].replace("SDK 1.8 起", "SDK 1.10 起");
    for (const [index, [, replacement]] of replacements.entries()) {
      if (source.includes(replacement)) continue;
      // 兼容已按旧注释安装的 1.10.0 补丁，其余结构仍逐项校验。
      if (index === 0 && source.includes(legacyFirst)) continue;
      throw new Error("Pi SDK entry storage patch is incomplete");
    }
    return { source, status: "already-patched" };
  }
  let patched = source;
  for (const [from, to] of replacements) {
    const index = patched.indexOf(from);
    if (index < 0 || patched.indexOf(from, index + from.length) >= 0) {
      throw new Error("Pi SDK entry storage source differs from reviewed 1.12.0");
    }
    patched = patched.replace(from, () => to);
  }
  return { source: patched, status: "patched" };
}


const STATS_MARKER = "pi-web-entry-reference-statistics-v1";
const STATS_FROM = `                if (Array.isArray(assistantMsg.content)) {
                    toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
                }`;
const STATS_TO = `                // ${STATS_MARKER}: do not hydrate compacted assistant payloads for statistics.
                const cachedToolCalls = this.sessionManager.entryReferenceAdapter?.getToolCallCount?.(assistantMsg);
                if (cachedToolCalls !== undefined) {
                    toolCalls += cachedToolCalls;
                }
                else if (Array.isArray(assistantMsg.content)) {
                    toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
                }`;

/** 只替换已复核的统计循环，保留 SDK 的用量、上下文统计和未接入适配器的行为。 */
export function patchPiSdkEntryStatistics(source) {
  if (source.includes(STATS_MARKER)) {
    if (!source.includes(STATS_TO)) throw new Error("Pi SDK entry statistics patch is incomplete");
    return { source, status: "already-patched" };
  }
  const index = source.indexOf(STATS_FROM);
  if (index < 0 || source.indexOf(STATS_FROM, index + STATS_FROM.length) >= 0) {
    throw new Error("Pi SDK entry statistics source differs from reviewed 1.12.0");
  }
  return { source: source.replace(STATS_FROM, () => STATS_TO), status: "patched" };
}
