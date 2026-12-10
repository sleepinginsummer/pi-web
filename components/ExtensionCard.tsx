"use client";

import { ChevronDown } from "lucide-react";
import type { KeyboardEventHandler, ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";

/**
 * 扩展请求卡的统一外壳：与 ask 问卷共用 `.ask-questionnaire` 那套卡片样式，贴在输入框上方。
 *
 * 之前 select 有自己的一套卡片，confirm / input / editor 与 custom 面板则是聊天区正中的
 * 覆盖层，同一个插件在不同方法下会弹出三种长相。这里把「徽标 + 次要信息 + 折叠/关闭」
 * 的头部与底部按钮区收成一份，各类请求只填充正文，样式由 CSS 统一。
 */
export function ExtensionCard({
  ariaLabel,
  pill,
  meta,
  onCollapse,
  onStop,
  stopLabel,
  footer,
  wide = false,
  flushBody = false,
  className,
  cardRef,
  onKeyDown,
  children,
}: {
  ariaLabel: string;
  /** 头部左侧的徽标：表示这是哪一类扩展请求。 */
  pill: string;
  /** 徽标之后的次要信息：倒计时、排队数等。 */
  meta?: ReactNode;
  onCollapse?: () => void;
  onStop?: () => void;
  stopLabel?: string;
  /** 底部按钮区；不给就不渲染底栏。 */
  footer?: ReactNode;
  /** 终端式面板需要比输入框更宽，用它占满聊天区可见宽度。 */
  wide?: boolean;
  /** 正文自己带内边距（custom 面板的 <pre>），去掉卡片正文的 padding。 */
  flushBody?: boolean;
  /** 额外类名：终端式面板靠 `.extension-custom-panel` 复用按键栏的主题变量。 */
  className?: string;
  cardRef?: React.Ref<HTMLDivElement>;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className={`ask-questionnaire${wide ? " is-wide" : ""}${className ? ` ${className}` : ""}`}
    >
      <div className="ask-questionnaire-header">
        <div className="ask-questionnaire-tabs">
          <span className="extension-card-pill">{pill}</span>
          {meta}
        </div>
        <div className="extension-card-actions">
          {onCollapse && (
            <button
              type="button"
              onClick={onCollapse}
              className="ask-collapse-button"
              aria-label={t("chat.askCollapse")}
              title={t("chat.askCollapse")}
            >
              <ChevronDown size={17} aria-hidden="true" />
            </button>
          )}
          {onStop && stopLabel && (
            <button type="button" onClick={onStop} className="extension-card-stop">{stopLabel}</button>
          )}
        </div>
      </div>
      <div className={`ask-questionnaire-body${flushBody ? " is-flush" : ""}`}>{children}</div>
      {footer && <div className="ask-questionnaire-actions">{footer}</div>}
    </div>
  );
}
