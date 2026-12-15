export interface TerminalTab {
  id: string;
  cwd: string;
  /** 该标签在所属目录的终端编号，从第二个起显示为"name (2)"；标签存活期间固定不变。 */
  n: number;
  restored?: boolean;
  closing?: "close" | "restart";
}

export const TERMINAL_TABS_KEY = "pi-web:terminal-tabs";

export function newTerminalTab(cwd: string, n = 1): TerminalTab {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { id, cwd, n };
}

/** 该目录尚未占用的最小编号，关闭终端后其编号可被复用。 */
export function nextTerminalNumber(tabs: readonly TerminalTab[], cwd: string): number {
  let n = 1;
  while (tabs.some((tab) => tab.cwd === cwd && tab.n === n)) n += 1;
  return n;
}

export function terminalTabLabel(tab: TerminalTab, folderName: string): string {
  return tab.n > 1 ? `${folderName} (${tab.n})` : folderName;
}

export function restoreTerminalTabs(raw: string | null): { tabs: TerminalTab[]; activeId: string | null; open: boolean } {
  try {
    const saved = JSON.parse(raw ?? "null");
    const tabs: TerminalTab[] = [];
    for (const tab of Array.isArray(saved?.tabs) ? saved.tabs : []) {
      if (tab && typeof tab.id === "string" && /^[a-f0-9]{32}$/.test(tab.id)
        && typeof tab.cwd === "string" && tab.cwd.trim()
        && !tabs.some((existing) => existing.id === tab.id)) {
        // 一个目录支持多个终端之前保存的标签没有编号：那时每个目录只有一个终端。
        tabs.push({ id: tab.id, cwd: tab.cwd, n: Number.isSafeInteger(tab.n) && tab.n > 0 ? tab.n : 1, restored: true });
      }
    }
    return { tabs, activeId: tabs.some((tab) => tab.id === saved.activeId) ? saved.activeId : null, open: saved?.open === true };
  } catch {
    return { tabs: [], activeId: null, open: false };
  }
}
