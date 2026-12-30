"use client";

// 低频组件的按需加载入口。
//
// 这些组件只在「打开侧栏文件面板 / 切到团队视图 / 点开回收站、目录选择器、分支导航、
// 消息暂存、工具设置」时才真正渲染，静态引入却让首屏 page chunk 背着几千行代码
// （首屏 page-*.js 一度 1.28 MB raw）。集中在这里引入，避免每个调用点各写一遍
// loading 占位，也让「哪些东西不在首屏」有一处可查。
//
// 两点约定：
// - 一律 `ssr: false`：它们都是交互面板，首屏 HTML 里本来就不该有它们。
// - 不画 loading 占位：面板按需弹出，占位块会比空白更突兀，chunk 到达后直接出现。
// - `next/dynamic` 会把 `ref` 留在自己的包装层（那是它的 retry 句柄），组件拿不到；
//   需要实例句柄的组件（如 FileExplorer）用 `handleRef` 这类普通 prop 传进去。
// - options 必须是字面量：抽成共享常量会被编译期检查拒绝（invalid-dynamic-options-type）。

import dynamic from "next/dynamic";
import { useState, type ComponentProps } from "react";

const NoPlaceholder = () => null;

/** 侧栏文件面板（components/FileExplorer.tsx）。 */
export const LazyFileExplorer = dynamic(
  () => import("./FileExplorer").then((module) => ({ default: module.FileExplorer })),
  { ssr: false, loading: NoPlaceholder },
);

/** 侧栏团队视图（components/TeamSidebarSection.tsx）。 */
export const LazyTeamSidebarSection = dynamic(
  () => import("./TeamSidebarSection").then((module) => ({ default: module.TeamSidebarSection })),
  { ssr: false, loading: NoPlaceholder },
);

/** 回收站面板（components/TrashPanel.tsx）。 */
export const LazyTrashPanel = dynamic(
  () => import("./TrashPanel").then((module) => ({ default: module.TrashPanel })),
  { ssr: false, loading: NoPlaceholder },
);

let pickerModule: Promise<typeof import("./DirectoryPicker")> | undefined;
let readyPicker: typeof import("./DirectoryPicker").DirectoryPicker | undefined;

function loadDirectoryPicker() {
  return pickerModule ??= import("./DirectoryPicker").then(module => {
    readyPicker = module.DirectoryPicker;
    return module;
  }).catch((error) => {
    pickerModule = undefined;
    throw error;
  });
}

export function preloadDirectoryPicker() {
  // 预加载失败不打断侧栏，真正打开时重新尝试。
  void loadDirectoryPicker().catch(error => console.debug("目录选择器预加载失败", error));
}

/** 目录选择器（components/DirectoryPicker.tsx）。 */
const DeferredDirectoryPicker = dynamic(
  () => loadDirectoryPicker().then((module) => ({ default: module.DirectoryPicker })),
  { ssr: false, loading: NoPlaceholder },
);

export function LazyDirectoryPicker(props: ComponentProps<typeof DeferredDirectoryPicker>) {
  // 已加载的模块直接挂载，避免首次点击仍等待 Suspense。一次打开只选一次组件，防止重挂载丢失输入。
  const [Picker] = useState(() => readyPicker ?? DeferredDirectoryPicker);
  return <Picker {...props} />;
}

/** 顶栏的分支导航（components/BranchNavigator.tsx）。 */
export const LazyBranchNavigator = dynamic(
  () => import("./BranchNavigator").then((module) => ({ default: module.BranchNavigator })),
  { ssr: false, loading: NoPlaceholder },
);

/** 输入框旁的消息暂存（components/MessageStash.tsx）。 */
export const LazyMessageStash = dynamic(
  () => import("./MessageStash").then((module) => ({ default: module.MessageStash })),
  { ssr: false, loading: NoPlaceholder },
);

/** 工具设置弹窗（components/ToolSettingsDialog.tsx）。 */
export const LazyToolSettingsDialog = dynamic(
  () => import("./ToolSettingsDialog").then((module) => ({ default: module.ToolSettingsDialog })),
  { ssr: false, loading: NoPlaceholder },
);

/** 右侧大纲轨道 / 移动端大纲抽屉（components/ChatMinimap.tsx）。 */
export const LazyChatMinimap = dynamic(
  () => import("./ChatMinimap").then((module) => ({ default: module.ChatMinimap })),
  { ssr: false, loading: NoPlaceholder },
);

/** 输入框的 `@` / `/` / 历史记录弹窗（components/InputPalettes.tsx）。 */
export const LazyHistoryPalette = dynamic(
  () => import("./InputPalettes").then((module) => ({ default: module.HistoryPalette })),
  { ssr: false, loading: NoPlaceholder },
);

export const LazySlashPalette = dynamic(
  () => import("./InputPalettes").then((module) => ({ default: module.SlashPalette })),
  { ssr: false, loading: NoPlaceholder },
);

export const LazyFileMentionPalette = dynamic(
  () => import("./InputPalettes").then((module) => ({ default: module.FileMentionPalette })),
  { ssr: false, loading: NoPlaceholder },
);
