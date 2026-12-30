import type { ReactNode } from "react";

export const iconProps = {
  width: 13,
  height: 13,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

/** 入口上的「图标 + 数量」，服务器和任务共用同一套样式。 */
export function CountBadge({ count, icon }: { count: number; icon: ReactNode }) {
  return (
    <span className="dev-servers-count" aria-hidden="true">
      <svg {...iconProps} width={9} height={9}>{icon}</svg>
      {count}
    </span>
  );
}
