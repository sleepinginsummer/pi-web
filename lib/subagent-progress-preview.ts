import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { messageText, projectRunMessages, type SubagentActiveTool } from "./subagent-progress";
import { shortenText } from "./text-cut";

export interface SubagentPreview {
  text: string;
  tools: string[];
  calls: number;
}

type Source = { manager: SessionManager; from: number; initialLeaf: string | null };
type Snapshot = { count: number; leaf: string | null; text: string; lastTool: string; completed: number };
// The source belongs to a single dispatch, including when a session is resumed.
const snapshots = new WeakMap<Source, Snapshot>();

export function readSubagentPreview(source: Source, active: readonly SubagentActiveTool[]): SubagentPreview {
  const { manager, from } = source;
  const count = manager.getEntryCount();
  const leaf = manager.getLeafId();
  let state = snapshots.get(source) ?? { count: from, leaf: source.initialLeaf, text: "", lastTool: "", completed: 0 };
  if (state.count !== count || state.leaf !== leaf) {
    // Follow only the new suffix. A branch change or a context edit may invalidate earlier text.
    const delta = count - state.count;
    const added = [];
    let id = leaf;
    while (id && added.length < delta) {
      const entry = manager.getEntry(id);
      if (!entry || entry.type === "context_edit") break;
      added.push(entry);
      id = entry.parentId;
    }
    const contiguous = added.length === delta && state.leaf === id;
    if (!contiguous) {
      // The entry count is file-wide. A leaf switch can leave it unchanged, and a resume
      // must never pull messages from the previous dispatch or a sibling branch.
      const run = new Map(manager.getEntries().slice(from).map((entry) => [entry.id, entry]));
      added.length = 0;
      id = leaf;
      while (id) {
        const entry = run.get(id);
        if (!entry) break;
        added.push(entry);
        run.delete(id);
        id = entry.parentId;
      }
    }
    const messages = projectRunMessages(added.reverse(), 0);
    state = contiguous ? { ...state, count, leaf } : { count, leaf, text: "", lastTool: "", completed: 0 };
    for (const message of messages) {
      if (message.role === "assistant") {
        const text = messageText(message);
        if (text) state.text = shortenText(text.replace(/\s+/g, " "), 180);
      } else if (message.role === "toolResult") {
        state.completed++;
        if (typeof message.toolName === "string") state.lastTool = shortenText(message.toolName, 48);
      }
    }
    snapshots.set(source, state);
  }
  return {
    text: state.text,
    tools: active.length ? [...new Set(active.map((tool) => shortenText(tool.toolName, 48)))].slice(0, 3) : state.lastTool ? [state.lastTool] : [],
    calls: state.completed + active.length,
  };
}
