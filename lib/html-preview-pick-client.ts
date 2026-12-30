// Only the active raw document can supply a selection. A password-protected
// preview redirects once, inserting its directory credential before the path.
import { encodeFilePathForApi, getRelativeFilePath } from "./file-paths";

export const PICK_HELLO = "pi-web/pick-hello";
export const PICK_READY = "pi-web/pick-ready";
export const PICK_SET = "pi-web/pick";
export const PICK_DONE = "pi-web/picked";
export const PICK_CANCEL = "pi-web/pick-cancel";

export function parsePickedLines(value: unknown): { startLine: number; endLine: number } | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,9})(?:-(\d{1,9}))?$/.exec(value);
  if (!match) return null;
  const startLine = Number(match[1]);
  const endLine = match[2] === undefined ? startLine : Number(match[2]);
  if (startLine < 1 || endLine < startLine) return null;
  return { startLine, endLine };
}

export function pickedMentionPath(entryFile: string, pagePathname: unknown, cwd?: string): string | null {
  if (typeof pagePathname !== "string" || !/\.html?$/i.test(entryFile) || /[\0-\x1f\x7f"]/.test(entryFile)) return null;
  const path = pagePathname.replace(/^\/api\/files\/raw\/~preview-[\w-]+\.[\w-]+\//, "/api/files/raw/");
  if (path !== `/api/files/raw/${encodeFilePathForApi(entryFile)}`) return null;
  // The path used for insertion always comes from the viewer, never postMessage.
  return getRelativeFilePath(entryFile, cwd);
}
