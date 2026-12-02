import type { CSSProperties } from "react";

/** 拖拽开始时记录的单项静态位置快照（坐标相对于同一参考基准，避免动画过程中反复抖动）。 */
export interface ReorderItemRect {
  id: string;
  top: number;
  height: number;
  /** 可选：单独指定指针命中区域（如展开项目的标题栏），排挤位移仍使用整块 top/height。 */
  hitTop?: number;
  hitHeight?: number;
}

function itemHitMidY(rect: ReorderItemRect): number {
  const top = rect.hitTop ?? rect.top;
  const height = rect.hitHeight ?? rect.height;
  return top + height / 2;
}

/**
 * 根据拖拽开始时的静态快照与当前指针纵坐标，计算应该排挤到的目标索引。
 * 越过上方项命中区中点时向上占位，越过下方项命中区中点时向下占位；留在自身区间内返回 sourceIndex。
 */
export function computeReorderTargetIndex(
  rects: readonly ReorderItemRect[],
  sourceIndex: number,
  pointerY: number,
): number {
  if (rects.length <= 1 || sourceIndex < 0 || sourceIndex >= rects.length) return sourceIndex;
  for (let index = 0; index < sourceIndex; index += 1) {
    const mid = itemHitMidY(rects[index]);
    if (pointerY <= mid) return index;
  }
  let target = sourceIndex;
  for (let index = sourceIndex + 1; index < rects.length; index += 1) {
    const mid = itemHitMidY(rects[index]);
    if (pointerY >= mid) target = index;
    else break;
  }
  return target;
}

/** 源项在列表中占用的垂直步进（含相邻项之间的间距）。 */
function resolveSourceStride(rects: readonly ReorderItemRect[], sourceIndex: number): number {
  const source = rects[sourceIndex];
  if (sourceIndex + 1 < rects.length) {
    return Math.max(source.height, rects[sourceIndex + 1].top - source.top);
  }
  if (sourceIndex > 0) {
    const prev = rects[sourceIndex - 1];
    const gap = Math.max(0, source.top - (prev.top + prev.height));
    return source.height + gap;
  }
  return source.height;
}

/**
 * 计算列表里第 index 项在 sourceIndex -> targetIndex 排挤预览时的 translateY（单位 px）。
 * 不等高列表也能精确严丝合缝地互换位置，避免松手重排时跳变。
 */
export function computeReorderShift(
  rects: readonly ReorderItemRect[],
  sourceIndex: number,
  targetIndex: number,
  index: number,
): number {
  if (
    sourceIndex < 0
    || targetIndex < 0
    || sourceIndex >= rects.length
    || targetIndex >= rects.length
    || index < 0
    || index >= rects.length
    || sourceIndex === targetIndex
  ) {
    return 0;
  }

  if (index === sourceIndex) {
    const source = rects[sourceIndex];
    const target = rects[targetIndex];
    if (sourceIndex < targetIndex) {
      return (target.top + target.height) - (source.top + source.height);
    }
    return target.top - source.top;
  }

  const stride = resolveSourceStride(rects, sourceIndex);
  if (sourceIndex < targetIndex && index > sourceIndex && index <= targetIndex) {
    return -stride;
  }
  if (sourceIndex > targetIndex && index >= targetIndex && index < sourceIndex) {
    return stride;
  }
  return 0;
}

/** 拖拽进行中给列表项附加的排挤位移与占位提示样式；非拖拽态返回 undefined，保证 drop 后无缝落位。 */
export function getReorderItemStyle(
  active: boolean,
  isSource: boolean,
  shiftY: number,
): CSSProperties | undefined {
  if (!active) return undefined;
  return {
    transform: shiftY !== 0 ? `translate3d(0, ${shiftY}px, 0)` : "translate3d(0, 0, 0)",
    transition: "transform 180ms cubic-bezier(0.2, 0, 0, 1), opacity 120ms ease",
    willChange: "transform",
    ...(isSource
      ? {
          opacity: 0.42,
          outline: "1px dashed var(--accent)",
          outlineOffset: -1,
          borderRadius: 6,
          zIndex: 1,
        }
      : null),
  };
}
