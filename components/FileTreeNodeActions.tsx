"use client";

import { encodeFilePathForApi, getRelativeFilePath } from "@/lib/file-paths";
import { RevealFileButton } from "./RevealFileButton";

interface Props {
  fullPath: string;
  isDirectory: boolean;
  cwd: string;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  /** 桌面悬浮操作条只放图标：文字标签（@提及 / 在访达中打开）比图标宽三倍，
   *  侧栏只有 336px 时会把文件名挤成 0 宽，点文件时会落到旁边的按钮上。说明改由 title 提示。 */
  iconOnly?: boolean;
  /** 移动端左滑操作条里只留一个 @：位置紧，放不下更多按钮。 */
  compact?: boolean;
  labels: {
    insertPath: string;
    download: string;
    mention: string;
    reveal: string;
    revealWindows: string;
    revealLinux: string;
    revealError: string;
  };
}

const actionStyle = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  height: 20,
  padding: "0 5px",
  background: "var(--bg-panel)",
  border: "1px solid var(--border)",
  borderRadius: 4,
  color: "var(--text-muted)",
  cursor: "pointer",
  textDecoration: "none",
} as const;


/** 文件树条目的悬浮操作区，避免 TreeNode 继续承载具体操作状态和请求。 */
export function FileTreeNodeActions({ fullPath, isDirectory, cwd, onAtMention, compact = false, iconOnly = false, labels }: Props) {
  // 移动端左滑只留 @（把路径插入聊天）；没有这个动作时整条不显示，别滑出一块空白。
  if (compact && !onAtMention) return null;

  return (
    <span onClick={(event) => event.stopPropagation()} style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
      {onAtMention && (
        <button
          type="button"
          onClick={() => onAtMention(getRelativeFilePath(fullPath, cwd), isDirectory)}
          title={labels.insertPath}
          aria-label={labels.insertPath}
          style={{
            ...actionStyle,
            color: "var(--accent)",
            fontSize: 11,
            fontWeight: 600,
            ...(compact ? { padding: "0 8px", height: 24, minWidth: 30, fontSize: 13 } : null),
            ...(iconOnly ? { padding: "0 6px", minWidth: 24, fontSize: 13, fontWeight: 700 } : null),
          }}
        >
          {compact || iconOnly ? "@" : `@${labels.mention}`}
        </button>
      )}
      {!compact && !isDirectory && (
        <a
          href={`/api/files/${encodeFilePathForApi(fullPath)}?type=download`}
          download
          title={labels.download}
          aria-label={labels.download}
          style={actionStyle}
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        </a>
      )}
      {!compact && (
        <RevealFileButton
          fullPath={fullPath}
          labels={{
            macos: labels.reveal,
            windows: labels.revealWindows,
            linux: labels.revealLinux,
          }}
          errorLabel={labels.revealError}
          showLabel={!iconOnly}
          style={actionStyle}
        />
      )}
    </span>
  );
}
