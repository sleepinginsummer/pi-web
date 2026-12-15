"use client";

import { useCallback, useRef, useState } from "react";
import {
  closeFileTab,
  EMPTY_FILE_PANEL,
  type FilePanelState,
  type OpenFileOptions,
} from "@/lib/file-panel-model";
import type { FileViewerState } from "@/lib/file-viewer-state";
import { dropFileDrafts, moveFileDrafts } from "@/lib/file-drafts";
import {
  dropDeletedFileTabs,
  movedFilePath,
  openFileTab as openFileTabState,
  retargetFileTabId,
  retargetFileTabs,
  saveFileViewerState,
  saveParkedFileViewerState,
  switchFileWorkspace,
  type ParkedFileWorkspace,
} from "@/components/file-tab-state";

type ViewerTab = FilePanelState["tabs"][number] & {
  viewerState?: FileViewerState;
  viewerRevision?: number;
};
type PanelState = Omit<FilePanelState, "tabs"> & { tabs: ViewerTab[] };

export function useFilePanel({ isMobile, onMobileOpen }: { isMobile: boolean; onMobileOpen: () => void }) {
  const [state, setState] = useState<PanelState>({ ...EMPTY_FILE_PANEL, tabs: [] });
  const stateRef = useRef(state);
  stateRef.current = state;
  // 离开的项目暂存其文件标签，切回时恢复（#281 的项目隔离保持不变）。
  const parkedWorkspacesRef = useRef(new Map<string, ParkedFileWorkspace>());
  // 每次切换项目递增。正在卸载的查看器按渲染时的代数上报状态，避免写进另一个项目同路径的标签。
  const [workspaceGeneration, setWorkspaceGeneration] = useState(0);
  const workspaceGenerationRef = useRef(0);

  const openFile = useCallback((filePath: string, fileName: string, options?: OpenFileOptions) => {
    const tabId = `file:${filePath}`;
    const target = options?.target;
    const page = typeof target === "number" ? target : target?.page ?? options?.page;
    const lines = typeof target === "object" && target ? target.lines : undefined;
    setState((current) => ({
      tabs: openFileTabState(current.tabs as Parameters<typeof openFileTabState>[0], {
        tabId,
        fileName,
        filePath,
        sourceSessionId: options?.sourceSessionId,
        modeHint: options?.modeHint,
        page,
        lines,
      }) as ViewerTab[],
      activeTabId: tabId,
      isOpen: true,
    }));
    if (isMobile) onMobileOpen();
  }, [isMobile, onMobileOpen]);

  const closeTab = useCallback((tabId: string) => {
    setState((current) => closeFileTab(current, tabId) as PanelState);
  }, []);

  const clear = useCallback(() => setState(EMPTY_FILE_PANEL), []);
  const close = useCallback(() => setState((current) => ({ ...current, isOpen: false })), []);
  const open = useCallback(() => setState((current) => ({ ...current, isOpen: true })), []);
  const toggle = useCallback(() => setState((current) => ({ ...current, isOpen: !current.isOpen })), []);
  const activateTab = useCallback((tabId: string) => setState((current) => ({
    ...current,
    activeTabId: tabId,
    isOpen: true,
  })), []);
  const selectTab = useCallback((tabId: string) => setState((current) => (
    current.tabs.some((tab) => tab.id === tabId) ? { ...current, activeTabId: tabId } : current
  )), []);
  const switchWorkspace = useCallback((currentKey: string | null, nextKey: string) => {
    if (currentKey === nextKey) return;
    const current = stateRef.current;
    const next = switchFileWorkspace(parkedWorkspacesRef.current, currentKey, nextKey, {
      tabs: current.tabs as Parameters<typeof switchFileWorkspace>[3]["tabs"],
      activeTabId: current.activeTabId,
      open: current.isOpen && current.tabs.length > 0,
    }, workspaceGenerationRef.current);
    workspaceGenerationRef.current += 1;
    setWorkspaceGeneration(workspaceGenerationRef.current);
    setState({ tabs: next.tabs as ViewerTab[], activeTabId: next.activeTabId, isOpen: next.open });
  }, []);

  const saveViewerState = useCallback((generation: number, tabId: string, viewerRevision: number, viewerState: FileViewerState) => {
    if (generation !== workspaceGenerationRef.current) {
      saveParkedFileViewerState(parkedWorkspacesRef.current, generation, tabId, viewerRevision, viewerState);
      return;
    }
    setState((current) => ({
      ...current,
      tabs: saveFileViewerState(
        current.tabs as Parameters<typeof saveFileViewerState>[0],
        tabId,
        viewerRevision,
        viewerState,
      ) as ViewerTab[],
    }));
  }, []);

  const retargetEntry = useCallback((from: string, to: string) => {
    // 资源管理器移动/重命名条目时，未保存草稿随路径一起迁移。
    moveFileDrafts((filePath) => movedFilePath(filePath, from, to));
    setState((current) => ({
      ...current,
      tabs: retargetFileTabs(current.tabs as Parameters<typeof retargetFileTabs>[0], from, to) as ViewerTab[],
      activeTabId: current.activeTabId ? retargetFileTabId(current.activeTabId, from, to) : current.activeTabId,
    }));
    for (const [key, workspace] of parkedWorkspacesRef.current) {
      parkedWorkspacesRef.current.set(key, {
        ...workspace,
        tabs: retargetFileTabs(workspace.tabs, from, to),
        activeTabId: workspace.activeTabId ? retargetFileTabId(workspace.activeTabId, from, to) : null,
      });
    }
  }, []);

  const dropEntry = useCallback((deleted: string, hasOtherTabs: boolean) => {
    // 资源管理器删除条目时，对应（含其下）的草稿一并丢弃。
    dropFileDrafts((filePath) => movedFilePath(filePath, deleted, deleted) !== null);
    setState((current) => {
      const remaining = dropDeletedFileTabs(current.tabs as Parameters<typeof dropDeletedFileTabs>[0], deleted) as ViewerTab[];
      if (remaining === current.tabs) return current;
      const activeTabId = current.activeTabId && remaining.some((tab) => tab.id === current.activeTabId)
        ? current.activeTabId
        : remaining.at(-1)?.id ?? null;
      return {
        ...current,
        tabs: remaining,
        activeTabId,
        isOpen: current.isOpen && (remaining.length > 0 || hasOtherTabs),
      };
    });
    for (const [key, workspace] of parkedWorkspacesRef.current) {
      const tabs = dropDeletedFileTabs(workspace.tabs, deleted);
      if (tabs === workspace.tabs) continue;
      const activeTabId = tabs.some((tab) => tab.id === workspace.activeTabId) ? workspace.activeTabId : tabs.at(-1)?.id ?? null;
      parkedWorkspacesRef.current.set(key, { ...workspace, tabs, activeTabId, open: workspace.open && activeTabId !== null });
    }
  }, []);

  return {
    activeTabId: state.activeTabId,
    activateTab,
    clear,
    close,
    closeTab,
    dropEntry,
    isOpen: state.isOpen,
    open,
    openFile,
    retargetEntry,
    selectTab,
    saveViewerState,
    switchWorkspace,
    tabs: state.tabs,
    toggle,
    workspaceGeneration,
  };
}
