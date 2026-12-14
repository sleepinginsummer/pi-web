"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionInfo } from "@/lib/types";

import { useI18n } from "./useI18n";
import { requestSessionDelete, type SessionDeleteMode } from "@/lib/session-delete-client";

export type { SessionDeleteMode };
/** 确认条分两步：先选归档或删除，再对所选操作二次确认。 */
export type SessionDeleteStep = "choose" | SessionDeleteMode;

interface UseSessionItemMutationsOptions {
  session: SessionInfo;
  title: string;
  onRenamed?: () => void;
  onDeleted?: (id: string) => void;
  onDeleteError?: (message: string) => void;
  onSwipeOpenChange: (open: boolean) => void;
}

export function useSessionItemMutations({
  session,
  title,
  onRenamed,
  onDeleted,
  onDeleteError,
  onSwipeOpenChange,
}: UseSessionItemMutationsOptions) {
  const { t } = useI18n();
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [deleteStep, setDeleteStep] = useState<SessionDeleteStep | null>(null);
  const confirmDelete = deleteStep !== null;
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!renaming) return;
    const frameId = requestAnimationFrame(() => renameInputRef.current?.select());
    return () => cancelAnimationFrame(frameId);
  }, [renaming]);

  const beginRename = useCallback(() => {
    onSwipeOpenChange(false);
    setRenameValue(title);
    setRenaming(true);
  }, [onSwipeOpenChange, title]);

  const cancelRename = useCallback(() => setRenaming(false), []);

  const commitRename = useCallback(async () => {
    const name = renameValue.trim();
    setRenaming(false);
    if (renameValue === title || name === (session.name ?? "")) return;
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      onRenamed?.();
    } catch (error) {
      console.error("重命名会话失败", error);
    }
  }, [onRenamed, renameValue, session.id, session.name, title]);

  const performDelete = useCallback(async (mode: SessionDeleteMode) => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    try {
      const failure = await requestSessionDelete(session.id, mode);
      // 另一个窗口已移除这条会话时，本地也应收掉这一行。
      if (failure && failure.status !== 404) {
        console.error("归档或删除会话失败", { id: session.id, mode, status: failure.status });
        onDeleteError?.(t(mode === "archive" ? "sidebar.archiveFailed" : "sidebar.deleteFailed", { error: failure.error }));
        return;
      }
    } catch (error) {
      console.error("未收到归档或删除结果", { id: session.id, mode, error });
      onDeleteError?.(t("sidebar.deleteUnconfirmed"));
      return;
    } finally {
      deletingRef.current = false;
      setDeleting(false);
      setDeleteStep(null);
    }
    onDeleted?.(session.id);
  }, [onDeleted, onDeleteError, session.id, t]);

  const requestDelete = useCallback((skipToArchive = false) => {
    onSwipeOpenChange(false);
    // Shift+点击只省去选择这一步，归档仍要二次确认。
    setDeleteStep(skipToArchive ? "archive" : "choose");
  }, [onSwipeOpenChange]);

  const chooseDeleteMode = useCallback((mode: SessionDeleteMode) => setDeleteStep(mode), []);
  const backToDeleteChoice = useCallback(() => setDeleteStep("choose"), []);
  const cancelDelete = useCallback(() => setDeleteStep(null), []);

  return {
    renaming,
    renameValue,
    setRenameValue,
    renameInputRef,
    beginRename,
    cancelRename,
    commitRename,
    confirmDelete,
    deleteStep,
    deleting,
    requestDelete,
    chooseDeleteMode,
    backToDeleteChoice,
    cancelDelete,
    performDelete,
  };
}
