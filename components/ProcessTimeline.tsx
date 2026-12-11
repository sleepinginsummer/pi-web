"use client";

import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { formatToolDuration } from "@/lib/tool-timing";
import { processToolColor, processToolWeights, type ProcessTimelineLayout, type ProcessToolStep } from "@/lib/process-tool-summary";

export const PROCESS_TIMELINE_DENSE_STEPS = 60;

export function ProcessTimeline({ timeline, onSelect, t }: { timeline: ProcessTimelineLayout; onSelect: (id: string) => void; t: (key: string, params?: Record<string, string | number>) => string }) {
  const { steps, positions } = timeline;
  const rootRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const tipId = useId();
  const weights = processToolWeights(steps);
  const step = active === null ? undefined : steps[active];
  const label = (item: ProcessToolStep) => {
    if (item.kind === "thinking" && item.durationMs === undefined) return t("chat.processThinkingUnrecorded");
    const name = item.kind === "thinking" ? t("chat.processGeneration") : item.kind === "other" ? t("chat.processOtherDuration") : item.name;
    return `${name} · ${item.durationMs === undefined ? t("chat.processDurationUnknown") : `${item.estimated ? t("chat.processDurationEstimate") : ""}${formatToolDuration(item.durationMs)}`}`;
  };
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
    root.style.setProperty("--step-top", `${rect.top - bounds.top - 2}px`);
    const half = tip.offsetWidth / 2;
    tip.style.left = `${Math.max(half, Math.min(bounds.width - half, center))}px`;
  }, [active, steps]);
  const nearest = (clientX: number, clientY: number) => {
    let index = 0, distance = Infinity;
    buttons()?.forEach((node, i) => {
      const rect = node.getBoundingClientRect();
      const dx = Math.max(rect.left - clientX, 0, clientX - rect.right);
      const dy = positions ? Math.max(rect.top - clientY, 0, clientY - rect.bottom) : 0;
      const next = dx * dx + dy * dy;
      if (next < distance) { distance = next; index = i; }
    });
    return index;
  };
  const timelineLabel = t(positions ? "chat.processTimeline" : "chat.processSequence");
  return (
    <div ref={rootRef} className={`process-tool-timeline${steps.length > PROCESS_TIMELINE_DENSE_STEPS ? " is-dense" : ""}`}
      style={positions ? { height: timeline.lanes * 6 - 2 } : undefined}
      role="group" aria-label={timelineLabel} title={timelineLabel}
      onPointerMove={(event) => setActive(nearest(event.clientX, event.clientY))}
      onPointerLeave={() => setActive(null)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setActive(null); }}
      onClick={(event) => {
        // 同一时间可能有多条并行调用，指针必须同时按横向时间和纵向轨道命中。
        if (event.detail === 0) return;
        const target = steps[nearest(event.clientX, event.clientY)]?.targetId;
        if (target) { setActive(null); onSelect(target); }
      }}>
      {steps.map((item, index) => {
        const position = positions?.[index];
        return <button key={item.targetId ?? index} type="button" className="process-timeline-node"
          style={{ background: processToolColor(item.name, item.failed), ...(position
            ? { position: "absolute", minWidth: 0, left: `${position.left}%`, width: `${position.width}%`, top: position.lane * 6 }
            : { flexGrow: weights[index] }) }}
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
          }} />;
      })}
      {step && <>
        <span className="process-timeline-lift" style={{ background: processToolColor(step.name, step.failed), top: "var(--step-top, -2px)" }} />
        <div ref={tipRef} id={tipId} role="tooltip" className="process-timeline-tooltip" style={{ "--step-color": processToolColor(step.name, step.failed) } as CSSProperties}>{label(step)}</div>
      </>}
    </div>
  );
}
