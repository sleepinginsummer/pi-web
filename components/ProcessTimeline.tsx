"use client";

import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { formatToolDuration } from "@/lib/tool-timing";
import { processToolColor, processToolWeights, type ProcessToolStep } from "@/lib/process-tool-summary";

export const PROCESS_TIMELINE_DENSE_STEPS = 60;

export function ProcessTimeline({ steps, onSelect, t }: { steps: ProcessToolStep[]; onSelect: (id: string) => void; t: (key: string, params?: Record<string, string | number>) => string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const tipId = useId();
  const weights = processToolWeights(steps);
  const step = active === null ? undefined : steps[active];
  const label = (item: ProcessToolStep) => `${item.kind === "thinking" ? t("i18n.thinking") : item.name} · ${item.durationMs === undefined ? t("chat.processDurationUnknown") : `${item.estimated ? t("chat.processDurationEstimate") : ""}${formatToolDuration(item.durationMs)}`}`;
  const buttons = () => rootRef.current?.querySelectorAll<HTMLButtonElement>("button");
  // 节点的实际宽度保持不变；浮起的覆盖层和提示框不参与排版。
  useLayoutEffect(() => {
    const root = rootRef.current;
    const node = active === null ? undefined : root?.querySelectorAll<HTMLButtonElement>("button")[active];
    const tip = tipRef.current;
    if (!root || !node || !tip) return;
    const bounds = root.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    const center = rect.left - bounds.left + rect.width / 2;
    const width = Math.min(bounds.width, Math.max(8, rect.width));
    root.style.setProperty("--step-left", `${Math.max(0, Math.min(bounds.width - width, center - width / 2))}px`);
    root.style.setProperty("--step-width", `${width}px`);
    const half = tip.offsetWidth / 2;
    tip.style.left = `${Math.max(half, Math.min(bounds.width - half, center))}px`;
  }, [active, steps]);
  const nearest = (clientX: number) => {
    let index = 0, distance = Infinity;
    buttons()?.forEach((node, i) => {
      const rect = node.getBoundingClientRect();
      const next = Math.max(rect.left - clientX, 0, clientX - rect.right);
      if (next < distance) { distance = next; index = i; }
    });
    return index;
  };
  return (
    <div ref={rootRef} className={steps.length > PROCESS_TIMELINE_DENSE_STEPS ? "process-tool-timeline is-dense" : "process-tool-timeline"}
      role="group" aria-label={t("chat.processTimeline")}
      onPointerMove={(event) => setActive(nearest(event.clientX))}
      onPointerLeave={() => setActive(null)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setActive(null); }}
      onClick={(event) => {
        // 指针按真实位置命中，细节点和段间空隙也可点击；键盘激活由按钮处理。
        if (event.detail === 0) return;
        const target = steps[nearest(event.clientX)]?.targetId;
        if (target) { setActive(null); onSelect(target); }
      }}>
      {steps.map((item, index) => (
        <button key={item.targetId ?? index} type="button" className="process-timeline-node"
          style={{ flexGrow: weights[index], background: processToolColor(item.name, item.failed) }}
          aria-label={label(item)} aria-describedby={active === index ? tipId : undefined}
          aria-disabled={!item.targetId || undefined}
          onFocus={() => setActive(index)}
          onKeyDown={(event) => {
            if (event.key === "Escape") { setActive(null); return; }
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
              event.preventDefault();
              buttons()?.[(index + (event.key === "ArrowRight" ? 1 : -1) + steps.length) % steps.length]?.focus();
            }
          }}
          onClick={(event) => {
            if (event.detail === 0 && item.targetId) { event.stopPropagation(); setActive(null); onSelect(item.targetId); }
          }} />
      ))}
      {step && <>
        <span className="process-timeline-lift" style={{ background: processToolColor(step.name, step.failed) }} />
        <div ref={tipRef} id={tipId} role="tooltip" className="process-timeline-tooltip" style={{ "--step-color": processToolColor(step.name, step.failed) } as CSSProperties}>{label(step)}</div>
      </>}
    </div>
  );
}
