"use client";

import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent as ReactFocusEvent } from "react";
import { ChevronUp } from "lucide-react";
import { useI18n } from "@/hooks/useI18n";
import type { AskQuestionnaireAnswer, AskQuestionnaireState } from "@/hooks/useAgentSession";
import type { ExtensionUiRequest } from "@/lib/types";
import { AskDialog } from "./AskDialog";
import { AskQuestionnaire } from "./AskQuestionnaire";

type SelectRequest = Extract<ExtensionUiRequest, { method: "select" }>;

/**
 * 首屏加载结束会把整块浮层搬到另一棵树上（重新挂载一次）：正在打字的输入框会失焦，
 * 之后敲的键就丢了。这里按 ask id 记住焦点落在哪个输入框、光标在哪，挂载后复原。
 * 只记带 data-ask-focus 的控件（目前是问卷与选择弹窗里的自定义答案输入框），并且用户把
 * 焦点挪到别处（选项、按钮、浮层外）后就作废：只有离开前确实还在输入框里才值得抢回来。
 */
type AskFocusDraft = { key: string; start: number | null; end: number | null };
const FOCUS_DRAFT_LIMIT = 4;
const focusDrafts = new Map<string, AskFocusDraft>();

/** 把焦点与光标还给某个控件；不支持选区的 input 类型只恢复焦点。 */
function restoreFocusAndSelection(target: HTMLElement, draft: AskFocusDraft): void {
  target.focus({ preventScroll: true });
  if (draft.start === null || draft.end === null) return;
  if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)) return;
  try {
    target.setSelectionRange(draft.start, draft.end);
  } catch {
    // 某些 input 类型不支持选区：焦点已经回来了，忽略即可。
  }
}

function rememberAskFocus(id: string, draft: AskFocusDraft): void {
  if (focusDrafts.has(id)) focusDrafts.delete(id);
  focusDrafts.set(id, draft);
  while (focusDrafts.size > FOCUS_DRAFT_LIMIT) {
    const oldest = focusDrafts.keys().next().value;
    if (oldest === undefined) break;
    focusDrafts.delete(oldest);
  }
}

export type AskInputFlyoutRequest =
  | { kind: "questionnaire"; value: AskQuestionnaireState }
  | { kind: "select"; value: SelectRequest }
  | null;

export interface AskInputFlyoutActions {
  /** 返回 `true` 表示服务端已收下答案；草稿要等这个回执才能清。 */
  submitQuestionnaire: (answers: AskQuestionnaireAnswer[]) => void | Promise<boolean>;
  cancelQuestionnaire: () => void;
  select: (request: SelectRequest, value: string) => void;
  cancelSelect: (request: SelectRequest) => void;
  submitCustom: (request: SelectRequest, sentinelText: string, text: string) => void;
  stop: () => void;
}

interface AskInputFlyoutProps {
  ask: AskInputFlyoutRequest;
  actions: AskInputFlyoutActions;
  isMobile: boolean;
  /**
   * 收起状态由 ChatWindow 持有：它是这段界面的父级，加载态与正常态切换时不会重新挂载，
   * 用户刚收起的问卷因此不会自己又弹开（本组件自己的 state 会跟着重挂载复位）。
   */
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
}

export function AskInputFlyout({ ask, actions, isMobile, collapsed, onCollapsedChange }: AskInputFlyoutProps) {
  const { t } = useI18n();
  const activeAskId = ask?.kind === "questionnaire" ? ask.value.toolCallId : ask?.value.id ?? null;
  const flyoutRef = useRef<HTMLDivElement>(null);
  // 复原焦点与光标时不要把它当成新的用户输入位置记下来。
  const restoringRef = useRef(false);
  const title = ask?.kind === "questionnaire"
    ? ask.value.questions[0]?.question ?? ""
    : ask?.value.title ?? "";

  const expiresAt = ask?.kind === "select" ? ask.value.expiresAt : undefined;
  const [now, setNow] = useState(() => Date.now());
  const remainingSeconds = expiresAt === undefined ? null : Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const countdown = remainingSeconds === null ? null : t("chat.extensionExpiresIn", { seconds: remainingSeconds });
  const collapsedLabel = countdown ? `${t("chat.extensionPending")} ${title} ${countdown}` : t("chat.askExpand");

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  // 焦点走丢之前就记下来：输入、选区变化和方向键都会更新这份草稿。
  const captureAskFocus = (target: EventTarget | null) => {
    // 复原焦点时的 focus 事件会把光标位置重新记成 0，那样下一次重挂载就从开头恢复。
    if (restoringRef.current) return;
    if (!activeAskId || !(target instanceof HTMLElement)) return;
    const key = target.dataset.askFocus;
    if (!key) {
      // 焦点落在选项或按钮上：用户已经不在那个输入框里了。留着旧记录，首屏落地后就会把
      // 焦点抢回输入框，接着敲的字还会把当前题的选项答案改成自定义答案。
      focusDrafts.delete(activeAskId);
      return;
    }
    const selection = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      ? { start: target.selectionStart, end: target.selectionEnd }
      : { start: null, end: null };
    rememberAskFocus(activeAskId, { key, ...selection });
  };

  /** 焦点离开浮层（例如点回聊天输入框）时作废记录。 */
  const releaseAskFocus = (event: ReactFocusEvent<HTMLDivElement>) => {
    // 首屏落地会把整块浮层卸载，卸载时也会冒一次 blur，此时节点已脱离文档；
    // 那一份记录正是下一次挂载要用的，不能在这里清掉。
    if (!event.currentTarget.isConnected) return;
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    if (activeAskId) focusDrafts.delete(activeAskId);
  };

  // 重新挂载后把焦点和光标还给原来那个输入框，用户能接着打。
  useLayoutEffect(() => {
    if (!activeAskId) return;
    const draft = focusDrafts.get(activeAskId);
    if (!draft) return;
    const restore = () => {
      // 重新读一次：补恢复与这次调用之间用户可能已经把焦点移走，那份记录就作废了。
      const current = focusDrafts.get(activeAskId);
      if (!current) return;
      const target = flyoutRef.current?.querySelector<HTMLElement>(`[data-ask-focus="${current.key}"]`);
      if (!target) return;
      restoringRef.current = true;
      try {
        restoreFocusAndSelection(target, current);
      } finally {
        restoringRef.current = false;
      }
    };
    restore();
    // 输入框的值由父级 state 恢复，比这次布局提交晚一步回到 DOM；光标要等值就位再放一次，否则会落到开头。
    const timer = window.setTimeout(restore, 0);
    return () => window.clearTimeout(timer);
  }, [activeAskId]);
  useLayoutEffect(() => {
    const flyout = flyoutRef.current;
    const chat = flyout?.closest<HTMLElement>(".chat-window");
    const anchor = flyout?.parentElement;
    if (!activeAskId || !flyout || !chat || !anchor) return;
    const viewport = window.visualViewport;
    const update = () => {
      // 浮层底边锚定输入框，顶部只能到聊天区可见边界，不能按整个屏幕估算。
      const top = Math.max(chat.getBoundingClientRect().top, viewport?.offsetTop ?? 0);
      const available = Math.max(0, Math.floor(flyout.getBoundingClientRect().bottom - top - 8));
      chat.style.setProperty("--ask-available-height", `${available}px`);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(chat);
    observer.observe(anchor);
    if (anchor.parentElement && anchor.parentElement !== chat) observer.observe(anchor.parentElement);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      chat.style.removeProperty("--ask-available-height");
    };
  }, [activeAskId, isMobile]);
  if (!activeAskId) return null;

  const setCollapsed = (nextCollapsed: boolean) => onCollapsedChange(nextCollapsed);

  return (
    // 桌面端左侧留 52px（16px 边距 + 36px 左侧 ChatMinimap 占位），与 ChatInput 保持水平对齐。
    <div
      ref={flyoutRef}
      className="ask-input-flyout"
      style={{ paddingLeft: isMobile ? 16 : 52 }}
      onFocus={(event) => captureAskFocus(event.target)}
      onInput={(event) => captureAskFocus(event.target)}
      onKeyUp={(event) => captureAskFocus(event.target)}
      onSelect={(event) => captureAskFocus(event.target)}
      onBlur={releaseAskFocus}
    >
      <div className={`ask-input-flyout-content${collapsed ? " is-collapsed" : ""}`}>
        {collapsed && (
          <button
            type="button"
            className="ask-collapsed-bar"
            onClick={() => setCollapsed(false)}
            aria-label={collapsedLabel}
            title={countdown ? `${t("chat.askExpand")}: ${collapsedLabel}` : t("chat.askExpand")}
          >
            <span>{countdown ? `${t("chat.extensionPending")} ${title}` : title}</span>
            {countdown && <span>{countdown}</span>}
            <ChevronUp size={17} aria-hidden="true" />
          </button>
        )}
        <div className="ask-expanded-content" hidden={collapsed}>
          {ask?.kind === "questionnaire" ? (
            <AskQuestionnaire
              key={ask.value.toolCallId}
              questionnaire={ask.value}
              onSubmit={actions.submitQuestionnaire}
              onCancel={actions.cancelQuestionnaire}
              onCollapse={() => setCollapsed(true)}
            />
          ) : ask?.kind === "select" ? (
            <AskDialog
              request={ask.value}
              remainingSeconds={remainingSeconds}
              onSelect={actions.select}
              onCancel={actions.cancelSelect}
              onCustomSubmit={actions.submitCustom}
              onStop={actions.stop}
              onCollapse={() => setCollapsed(true)}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
