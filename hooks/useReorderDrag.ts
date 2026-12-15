"use client";

import { useCallback, useRef, useState, type CSSProperties, type DragEvent } from "react";
import {
  computeReorderShift,
  computeReorderTargetIndex,
  getReorderItemStyle,
  type ReorderItemRect,
} from "@/lib/reorder-drag";

interface ActiveDragState {
  sourceId: string;
  sourceIndex: number;
  targetIndex: number;
  rects: ReorderItemRect[];
}

interface UseReorderDragOptions {
  /** 允许的拖拽 MIME 类型；用于防止不同层级的拖拽互相干扰。 */
  dragType: string;
  /** 当前列表有序 ID。 */
  itemIds: readonly string[];
  /** 提交重排序（sourceId 移到 targetId 的位置）。 */
  onCommit: (sourceId: string, targetId: string) => void;
  /** 可选：固定行高列表（如虚拟化会话树）可直接提供静态坐标，无需读取 DOM。 */
  fixedItemHeight?: number;
  /** 可选：已经算好的各行位置（如按实测高度布局的虚拟化会话树）。 */
  itemRects?: readonly ReorderItemRect[];
}

/**
 * 侧边栏通用拖拽排挤动画 Hook：
 * 拖拽开始时捕获同级项静态布局快照，拖拽过程中按指针坐标平滑排挤让位，
 * 避免元素平移引发 dragover 反复抖动。
 */
export function useReorderDrag({
  dragType,
  itemIds,
  onCommit,
  fixedItemHeight,
  itemRects,
}: UseReorderDragOptions) {
  const [dragState, setDragState] = useState<ActiveDragState | null>(null);
  const dragStateRef = useRef<ActiveDragState | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const itemNodesRef = useRef(new Map<string, HTMLElement>());
  const hitNodesRef = useRef(new Map<string, HTMLElement>());

  const updateDragState = useCallback((next: ActiveDragState | null) => {
    dragStateRef.current = next;
    setDragState(next);
  }, []);

  const registerItem = useCallback((id: string) => (node: HTMLElement | null) => {
    if (node) itemNodesRef.current.set(id, node);
    else itemNodesRef.current.delete(id);
  }, []);

  /** 可选：为不等高容器（如展开后的项目块）单独注册命中区域（如标题栏），不影响整块排挤位移。 */
  const registerHitArea = useCallback((id: string) => (node: HTMLElement | null) => {
    if (node) hitNodesRef.current.set(id, node);
    else hitNodesRef.current.delete(id);
  }, []);

  const measureRects = useCallback((): ReorderItemRect[] => {
    if (itemRects !== undefined) {
      return itemRects.map((rect) => ({ ...rect }));
    }
    if (fixedItemHeight !== undefined) {
      return itemIds.map((id, index) => ({
        id,
        top: index * fixedItemHeight,
        height: fixedItemHeight,
      }));
    }
    const container = containerRef.current;
    const containerTop = container ? container.getBoundingClientRect().top : 0;
    const rects: ReorderItemRect[] = [];
    for (const id of itemIds) {
      const node = itemNodesRef.current.get(id);
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      const hitNode = hitNodesRef.current.get(id);
      const hitRect = hitNode ? hitNode.getBoundingClientRect() : null;
      rects.push({
        id,
        top: rect.top - containerTop,
        height: rect.height,
        ...(hitRect && hitRect.height > 0
          ? { hitTop: hitRect.top - containerTop, hitHeight: hitRect.height }
          : null),
      });
    }
    return rects;
  }, [fixedItemHeight, itemIds, itemRects]);

  const startDrag = useCallback((sourceId: string, event: DragEvent) => {
    const rects = measureRects();
    const sourceIndex = rects.findIndex((item) => item.id === sourceId);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(dragType, sourceId);
    if (sourceIndex < 0) return;
    updateDragState({
      sourceId,
      sourceIndex,
      targetIndex: sourceIndex,
      rects,
    });
  }, [dragType, measureRects, updateDragState]);

  const handleContainerDragOver = useCallback((event: DragEvent) => {
    const active = dragStateRef.current;
    if (!active) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";

    const container = containerRef.current;
    if (!container) return;
    const pointerY = event.clientY - container.getBoundingClientRect().top;
    const nextTarget = computeReorderTargetIndex(active.rects, active.sourceIndex, pointerY);
    if (nextTarget !== active.targetIndex) {
      updateDragState({ ...active, targetIndex: nextTarget });
    }
  }, [updateDragState]);

  const handleContainerDragLeave = useCallback((event: DragEvent) => {
    const active = dragStateRef.current;
    if (!active) return;
    const related = event.relatedTarget as Node | null;
    if (related && event.currentTarget.contains(related)) return;
    // 指针离开当前列表（例如把会话拖去聊天框引用）时，排挤项平滑回弹到原位。
    if (active.targetIndex !== active.sourceIndex) {
      updateDragState({ ...active, targetIndex: active.sourceIndex });
    }
  }, [updateDragState]);

  const handleContainerDrop = useCallback((event: DragEvent) => {
    const active = dragStateRef.current;
    if (!active) return;
    event.preventDefault();
    event.stopPropagation();

    const targetId = active.rects[active.targetIndex]?.id;
    const sourceId = active.sourceId;
    updateDragState(null);
    if (targetId && sourceId !== targetId) {
      onCommit(sourceId, targetId);
    }
  }, [onCommit, updateDragState]);

  const endDrag = useCallback(() => {
    if (dragStateRef.current) updateDragState(null);
  }, [updateDragState]);

  const getItemStyle = useCallback((id: string): CSSProperties | undefined => {
    if (!dragState) return undefined;
    const index = dragState.rects.findIndex((item) => item.id === id);
    if (index < 0) return undefined;
    const shiftY = computeReorderShift(dragState.rects, dragState.sourceIndex, dragState.targetIndex, index);
    return getReorderItemStyle(true, dragState.sourceId === id, shiftY);
  }, [dragState]);

  return {
    containerRef,
    isDragging: dragState !== null,
    draggingId: dragState?.sourceId ?? null,
    registerItem,
    registerHitArea,
    startDrag,
    endDrag,
    handleContainerDragOver,
    handleContainerDragLeave,
    handleContainerDrop,
    getItemStyle,
  };
}
