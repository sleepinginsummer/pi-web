"use client";

import { stripAnsi } from "@/lib/ansi";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { ExtensionUiRequest } from "@/lib/types";
import styles from "./AskDialog.module.css";
import { dropAskDraft, readAskDraft, writeAskDraft } from "@/lib/ask-draft-store";
import { MarkdownBody } from "./MarkdownBody";
import { ChevronDown } from "lucide-react";

type AskDialogRequest = Extract<ExtensionUiRequest, { method: "select" }>;

function findCustomOptionIndex(options: string[]): number {
  const lastIndex = options.length - 1;
  const lastOption = options[lastIndex];
  return lastIndex >= 0 && /^\d+\.\s/.test(lastOption) && !lastOption.includes(" — ") ? lastIndex : -1;
}

/**
 * 首屏加载中与首屏落地后是两棵不同的树：选择弹窗会在加载结束那一刻重新挂载一次；切走会话、
 * 刷新页面也一样。「Type something.」里敲了一半的答案按请求 id 存在浏览器里
 * （`lib/ask-draft-store.ts`），选答案或取消时清掉。
 */

function useAskDialogInteraction(
  request: AskDialogRequest,
  onSelect: (request: AskDialogRequest, value: string) => void,
  onCustomSubmit: (request: AskDialogRequest, sentinelText: string, text: string) => void,
) {
  const optionsRef = useRef<HTMLDivElement>(null);
  const [customOpen, setCustomOpen] = useState(() => readAskDraft(request.id)?.customOpen ?? false);
  const [customValue, setCustomValue] = useState(() => readAskDraft(request.id)?.customText ?? "");
  const customOptionIndex = findCustomOptionIndex(request.options);

  // 换了一条请求就把状态切到那条请求自己的草稿（重新挂载时则是恢复刚才的输入）。
  useEffect(() => {
    const draft = readAskDraft(request.id);
    setCustomOpen(draft?.customOpen ?? false);
    setCustomValue(draft?.customText ?? "");
  }, [request.id]);

  useEffect(() => {
    // 重新挂载时「Type something.」可能还开着：把焦点抢回选项会让输入框失焦，
    // onBlur 会关掉它并清空正文，刚恢复的草稿就白存了。
    if (customOpen) return;
    const frame = requestAnimationFrame(() => {
      optionsRef.current?.querySelector<HTMLElement>("[data-ask-option]")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [request.id, customOpen]);
  // 点开「Type something.」时把上次没写完的正文接回来：失焦只是收起输入框，不是放弃输入。
  const openCustom = () => {
    const stored = readAskDraft(request.id)?.customText ?? "";
    setCustomValue(stored);
    setCustomOpen(true);
    writeAskDraft(request.id, { customOpen: true, customText: stored });
  };
  const closeCustom = () => {
    setCustomOpen(false);
    // 失焦（点侧栏、点收起按钮、点别处）会把输入框收起，但正文要留着：
    // 用户可能只是切走看一眼，回来还要接着写。真正丢弃只在取消或回答之后。
    writeAskDraft(request.id, { customOpen: false, customText: customValue });
  };
  const updateCustomValue = (value: string) => {
    setCustomValue(value);
    writeAskDraft(request.id, { customOpen: true, customText: value });
  };
  const submitCustom = () => {
    const text = customValue.trim();
    if (!text || customOptionIndex < 0) {
      closeCustom();
      return;
    }
    dropAskDraft(request.id);
    onCustomSubmit(request, request.options[customOptionIndex], text);
  };

  // 选项使用统一的 roving focus，支持方向键、Home/End 和回车选择。
  const handleOptionsKeyDown = (event: ReactKeyboardEvent) => {
    if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End", "Enter", " "].includes(event.key)) return;
    const buttons = Array.from(optionsRef.current?.querySelectorAll<HTMLElement>("[data-ask-option]") ?? []);
    if (buttons.length === 0) return;
    const activeIndex = document.activeElement instanceof HTMLElement
      ? buttons.indexOf(document.activeElement)
      : -1;
    if (event.key === "Enter" || event.key === " ") {
      if (activeIndex < 0) return;
      event.preventDefault();
      if (activeIndex === customOptionIndex) openCustom();
      else {
        dropAskDraft(request.id);
        onSelect(request, buttons[activeIndex].dataset.askOption ?? "");
      }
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

  return {
    optionsRef,
    customOpen,
    customValue,
    customOptionIndex,
    setCustomValue: updateCustomValue,
    openCustom,
    closeCustom,
    submitCustom,
    handleOptionsKeyDown,
  };
}

function CustomAnswerOption({
  option,
  open,
  value,
  onOpen,
  onChange,
  onClose,
  onSubmit,
}: {
  option: string;
  open: boolean;
  value: string;
  onOpen: () => void;
  onChange: (value: string) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const { t } = useI18n();
  if (!open) {
    return (
      <button type="button" data-ask-option={option} onClick={onOpen} className={styles.option} title={t("chat.typeYourAnswer")}>
        {option}
      </button>
    );
  }
  return (
    <input
      data-ask-focus="custom-answer"
      autoFocus
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          onSubmit();
        } else if (event.key === "Escape") {
          event.preventDefault();
          onClose();
          event.stopPropagation();
        } else if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
          event.stopPropagation();
        }
      }}
      onBlur={onClose}
      placeholder={t("chat.typeYourAnswer")}
      aria-label={t("chat.typeYourAnswer")}
      className={styles.customInput}
    />
  );
}

// RPC fallback 会把 "Type something." sentinel 作为最后一项；该项点击后切换为内联输入。
export function AskDialog({ request, remainingSeconds, onSelect, onCancel, onCustomSubmit, onStop, onCollapse }: {
  request: AskDialogRequest;
  remainingSeconds: number | null;
  onSelect: (request: AskDialogRequest, value: string) => void;
  onCancel: (request: AskDialogRequest) => void;
  onCustomSubmit: (request: AskDialogRequest, sentinelText: string, text: string) => void;
  onStop: () => void;
  onCollapse: () => void;
}) {
  const { t } = useI18n();
  const interaction = useAskDialogInteraction(request, onSelect, onCustomSubmit);
  return (
    <div role="dialog" aria-label={request.title} onKeyDown={(event) => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        dropAskDraft(request.id);
        onCancel(request);
        return;
      }
      interaction.handleOptionsKeyDown(event);
    }} className={styles.card}>
      <div className={styles.header}>
        <div className={styles.title}>{request.title}</div>
        {remainingSeconds !== null && (
          <span>{t("chat.extensionExpiresIn", { seconds: remainingSeconds })}</span>
        )}
        <div className={styles.actions}>
          <button type="button" onClick={onCollapse} className={styles.collapse} aria-label={t("chat.askCollapse")} title={t("chat.askCollapse")}>
            <ChevronDown size={17} aria-hidden="true" />
          </button>
          <button type="button" onClick={onStop} className={styles.stop}>{t("chat.stop")}</button>
        </div>
      </div>
      <div ref={interaction.optionsRef} className={styles.options}>
        {request.options.map((option, index) => index === interaction.customOptionIndex ? (
          <CustomAnswerOption
            key={option}
            option={option}
            open={interaction.customOpen}
            value={interaction.customValue}
            onOpen={interaction.openCustom}
            onChange={interaction.setCustomValue}
            onClose={interaction.closeCustom}
            onSubmit={interaction.submitCustom}
          />
        ) : (
          <div
            key={option}
            role="button"
            tabIndex={0}
            data-ask-option={option}
            onClick={() => {
              dropAskDraft(request.id);
              onSelect(request, option);
            }}
            className={styles.option}
          >
            <div inert><MarkdownBody>{stripAnsi(option)}</MarkdownBody></div>
          </div>
        ))}
      </div>
    </div>
  );
}
