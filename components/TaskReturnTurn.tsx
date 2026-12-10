"use client";

import type { ReactNode } from "react";
import { useTaskDisclosure } from "./useTaskDisclosure";

/** 点任务事件条才挂载任务正文、工具过程和回复；搜索与大纲定位可以直接展开。 */
export function TaskReturnTurn({ revealToken, renderRow, renderRest }: {
  revealToken?: unknown;
  renderRow: (expanded: boolean, toggle: () => void) => ReactNode;
  renderRest: () => ReactNode;
}) {
  const disclosure = useTaskDisclosure(revealToken);
  return <>{renderRow(disclosure.expanded, disclosure.toggle)}{disclosure.expanded ? renderRest() : null}</>;
}

/** 连续任务只留最新一条；更早的只显示成功/失败数量，点开才挂载各条任务。 */
export function TaskReturnRun({ earlierCount, failedCount, revealToken, renderEarlier, renderLatest, t }: {
  earlierCount: number;
  failedCount: number;
  revealToken?: unknown;
  renderEarlier: () => ReactNode;
  renderLatest: () => ReactNode;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const { expanded, toggle } = useTaskDisclosure(revealToken);
  return (
    <>
      <button type="button" className="task-return-run-summary" onClick={toggle} aria-expanded={expanded}>
        <span className="chev" aria-hidden="true">›</span>
        <span>{t("chat.taskReturn.earlierTasks", { count: earlierCount })}</span>
        <span>{t("chat.taskReturn.succeeded", { count: earlierCount - failedCount })}</span>
        {failedCount > 0 && <span className="failed">{t("chat.taskReturn.failedCount", { count: failedCount })}</span>}
      </button>
      {expanded ? renderEarlier() : null}
      {renderLatest()}
    </>
  );
}
