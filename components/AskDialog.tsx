"use client";

import { stripAnsi } from "@/lib/ansi";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { ExtensionUiRequest } from "@/lib/types";
import { dropAskDraft, readAskDraft, writeAskDraft } from "@/lib/ask-draft-store";
import { ExtensionCard } from "./ExtensionCard";
import { MarkdownBody } from "./MarkdownBody";

type AskDialogRequest = Extract<ExtensionUiRequest, { method: "select" }>;

/**
 * RPC fallback 把「自己写答案」作为最后一项塞进 options（形如 `3. Type something.`）。
 * 它和其它选项的区别是：带 " — " 的选项是「标题 — 说明」结构，sentinel 没有。
 */
function findCustomOptionIndex(options: string[]): number {
  const lastIndex = options.length - 1;
  const lastOption = options[lastIndex];
  return lastIndex >= 0 && /^\d+\.\s/.test(lastOption) && !lastOption.includes(" — ") ? lastIndex : -1;
}

/**
 * 扩展的选择请求（`ctx.ui.select`）。卡片与 ask 问卷共用 `.ask-questionnaire` 那套外观：
 * 标题进正文、选项是带圆点的整行、sentinel 换成底部自定义答案输入框、底栏是取消/提交答案。
 *
 * 首屏加载中与首屏落地后是两棵不同的树：选择弹窗会在加载结束那一刻重新挂载一次；切走会话、
 * 刷新页面也一样。自定义答案按请求 id 存在浏览器里（`lib/ask-draft-store.ts`），
 * 选答案或取消时清掉。
 */
export function AskDialog({ request, waitingCount = 0, onSelect, onCancel, onCustomSubmit, onCollapse }: {
  request: AskDialogRequest;
  /** 同类型排在后面的请求数；每条答完才轮到下一条。 */
  waitingCount?: number;
  onSelect: (request: AskDialogRequest, value: string) => void;
  onCancel: (request: AskDialogRequest) => void;
  onCustomSubmit: (request: AskDialogRequest, sentinelText: string, text: string) => void;
  onCollapse: () => void;
}) {
  const { t } = useI18n();
  const optionsRef = useRef<HTMLDivElement>(null);
  const customOptionIndex = findCustomOptionIndex(request.options);
  const [customValue, setCustomValue] = useState(() => readAskDraft(request.id)?.customText ?? "");
  // 服务端到期由它自己关掉请求；这里只按秒显示倒计时。
  const [now, setNow] = useState(() => Date.now());
  const remainingSeconds = request.expiresAt === undefined
    ? null
    : Math.max(0, Math.ceil((request.expiresAt - now) / 1000));
  useEffect(() => {
    if (request.expiresAt === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [request.expiresAt]);
  // 换了一条请求就把状态切到那条请求自己的草稿（重新挂载时则是恢复刚才的输入）。
  useEffect(() => {
    setCustomValue(readAskDraft(request.id)?.customText ?? "");
  }, [request.id]);

  useEffect(() => {
    // 重新挂载时如果用户已经在写自定义答案，别再抢回选项：会把正在敲的字截断。
    if (readAskDraft(request.id)?.customText) return;
    const frame = requestAnimationFrame(() => {
      optionsRef.current?.querySelector<HTMLElement>("[data-ask-option]")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [request.id]);

  const cancel = () => {
    dropAskDraft(request.id);
    onCancel(request);
  };
  const answer = (option: string) => {
    dropAskDraft(request.id);
    onSelect(request, option);
  };
  const updateCustomValue = (value: string) => {
    setCustomValue(value);
    writeAskDraft(request.id, { customText: value });
  };
  const submitCustom = () => {
    const text = customValue.trim();
    if (!text || customOptionIndex < 0) return;
    dropAskDraft(request.id);
    onCustomSubmit(request, request.options[customOptionIndex], text);
  };

  // 选项使用统一的 roving focus，支持方向键、Home/End 和回车选择。
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End", "Enter", " "].includes(event.key)) return;
    // 自定义答案输入框里的方向键和回车归它自己。
    if (event.target instanceof HTMLElement && event.target.tagName === "TEXTAREA") return;
    const buttons = Array.from(optionsRef.current?.querySelectorAll<HTMLElement>("[data-ask-option]") ?? []);
    if (buttons.length === 0) return;
    const activeIndex = document.activeElement instanceof HTMLElement
      ? buttons.indexOf(document.activeElement)
      : -1;
    if (event.key === "Enter" || event.key === " ") {
      if (activeIndex < 0) return;
      event.preventDefault();
      answer(buttons[activeIndex].dataset.askOption ?? "");
      return;
    }
    event.preventDefault();
    let nextIndex: number;
    if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = buttons.length - 1;
    else {
      const delta = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
      nextIndex = (activeIndex + delta + buttons.length) % buttons.length;
    }
    buttons[nextIndex].focus();
  };

  return (
    <ExtensionCard
      ariaLabel={stripAnsi(request.title)}
      pill={t("chat.extensionRequest")}
      meta={(
        <>
          {waitingCount > 0 && (
            <span className="extension-card-meta">{t("chat.extensionMoreWaiting", { count: waitingCount })}</span>
          )}
          {remainingSeconds !== null && (
            <span className="extension-card-meta">{t("chat.extensionExpiresIn", { seconds: remainingSeconds })}</span>
          )}
        </>
      )}
      onCollapse={onCollapse}
      onKeyDown={handleKeyDown}
      footer={(
        <>
          <button type="button" onClick={cancel}>{t("chat.cancel")}</button>
          {customOptionIndex >= 0 && (
            <div>
              <button type="button" className="is-primary" disabled={!customValue.trim()} onClick={submitCustom}>
                {t("chat.askSubmit")}
              </button>
            </div>
          )}
        </>
      )}
    >
      <h2>{stripAnsi(request.title)}</h2>
      <div ref={optionsRef} className="ask-questionnaire-options">
        {request.options.map((option, index) => index === customOptionIndex ? null : (
          <div
            key={option}
            role="button"
            tabIndex={0}
            data-ask-option={option}
            onClick={() => answer(option)}
          >
            <span className="ask-questionnaire-choice" aria-hidden="true" />
            <span className="ask-questionnaire-option-text">
              {/* 选项正文可能是任意 markdown：inert 让里面的链接和按钮不会被点中。 */}
              <span inert><MarkdownBody>{stripAnsi(option)}</MarkdownBody></span>
            </span>
          </div>
        ))}
        {customOptionIndex >= 0 && (
          <textarea
            data-ask-focus="custom-answer"
            value={customValue}
            onChange={(event) => updateCustomValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey) return;
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              event.preventDefault();
              submitCustom();
            }}
            placeholder={t("chat.askCustomPlaceholder")}
            aria-label={t("chat.askCustomPlaceholder")}
          />
        )}
      </div>
    </ExtensionCard>
  );
}
