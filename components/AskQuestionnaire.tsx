"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useI18n } from "@/hooks/useI18n";
import type { AskQuestionnaireAnswer, AskQuestionnaireState } from "@/hooks/useAgentSession";
import { normalizeAskQuestionnairePreview } from "@/lib/ask-questionnaire-preview";
import { dropAskDraft, readAskDraft, writeAskDraft } from "@/lib/ask-draft-store";

/**
 * 首屏加载中与首屏落地后是两棵不同的树：ask 卡片会在加载结束那一刻重新挂载一次；切走会话、
 * 刷新页面也一样。已选答案与当前题号按工具调用 id 存在浏览器里（`lib/ask-draft-store.ts`），
 * 提交或取消时清掉，别让用户刚点的选项（或填的自定义答案）白填。
 */

/** 已完成的答案快照（题目数量对得上才用）：重新挂载不该把用户的选择清掉。 */
function restoredAnswers(
  toolCallId: string,
  questions: AskQuestionnaireState["questions"],
): Array<AskQuestionnaireAnswer | null> {
  const fresh = questions.map(() => null);
  const draft = readAskDraft(toolCallId)?.answers;
  return draft && draft.length === fresh.length ? draft : fresh;
}

/** 重新挂载时回到原来那一题（含末尾的复核页），不把用户从第 3 题拽回第 1 题。 */
function restoredPage(toolCallId: string, questionCount: number): number {
  const page = readAskDraft(toolCallId)?.page ?? 0;
  return Number.isInteger(page) && page >= 0 && page <= questionCount ? page : 0;
}

export function AskQuestionnaire({
  questionnaire,
  onSubmit,
  onCancel,
  onCollapse,
}: {
  questionnaire: AskQuestionnaireState;
  /** 返回 `true` 表示服务端已经收下答案；失败时调用方会保留问卷并给出错误。 */
  onSubmit: (answers: AskQuestionnaireAnswer[]) => void | Promise<boolean>;
  onCancel: () => void;
  onCollapse?: () => void;
}) {
  const { t } = useI18n();
  const [page, setPage] = useState(() => restoredPage(questionnaire.toolCallId, questionnaire.questions.length));
  const bodyRef = useRef<HTMLDivElement>(null);
  const [answers, setAnswers] = useState<Array<AskQuestionnaireAnswer | null>>(
    () => restoredAnswers(questionnaire.toolCallId, questionnaire.questions),
  );
  const isSingleQuestion = questionnaire.questions.length === 1;
  const question = questionnaire.questions[page];
  const isReview = !isSingleQuestion && page === questionnaire.questions.length;

  // 重新挂载（首屏落地）或换回同一个问卷（SSE 重连重建）都从暂存里恢复当前题与已选答案。
  useEffect(() => {
    setPage(restoredPage(questionnaire.toolCallId, questionnaire.questions.length));
    setAnswers(restoredAnswers(questionnaire.toolCallId, questionnaire.questions));
  }, [questionnaire.toolCallId, questionnaire.questions]);
  useEffect(() => {
    writeAskDraft(questionnaire.toolCallId, { page, answers });
  }, [answers, page, questionnaire.toolCallId]);

  useLayoutEffect(() => {
    // 切题从正文顶部开始，底部按钮与收起按钮不随正文滚动。
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [page]);
  /**
   * 答案真的交出去之后这份草稿才没用了。提交是异步的，失败时问卷会留在原地
   * （`submitting: false` + 错误提示），所以必须等成功回执再清，否则切走一次就丢光了。
   */
  const submitAnswers = (value: AskQuestionnaireAnswer[]) => {
    const result = onSubmit(value);
    void Promise.resolve(result).then(
      (accepted) => {
        if (accepted !== false) dropAskDraft(questionnaire.toolCallId);
      },
      () => {
        // 提交直接抛错：同样保留草稿。
      },
    );
  };
  const cancel = () => {
    dropAskDraft(questionnaire.toolCallId);
    onCancel();
  };
  const setAnswer = (answer: AskQuestionnaireAnswer) => {
    setAnswers((current) => current.map((value, index) => index === page ? answer : value));
  };
  const currentAnswer = answers[page];
  const isAnswerComplete = (answer: AskQuestionnaireAnswer | null, questionIndex: number) => {
    if (!answer) return false;
    if (answer.kind === "custom") return answer.text.trim().length > 0;
    return questionnaire.questions[questionIndex]?.multiSelect || answer.optionIndexes.length === 1;
  };
  const canContinue = isAnswerComplete(currentAnswer ?? null, page);

  return (
    <div
      className="ask-questionnaire"
      role="dialog"
      aria-label={isReview ? t("chat.askReview") : question.question}
    >
        {!isSingleQuestion ? (
          <div className="ask-questionnaire-header">
            <div className="ask-questionnaire-tabs">
              {questionnaire.questions.map((item, index) => (
                <button
                  key={`${item.header}-${index}`}
                  type="button"
                  className={page === index ? "is-active" : undefined}
                  onClick={() => setPage(index)}
                  disabled={questionnaire.submitting}
                >
                  {index + 1}. {item.header}
                </button>
              ))}
              <button type="button" className={isReview ? "is-active" : undefined} onClick={() => setPage(questionnaire.questions.length)} disabled={questionnaire.submitting}>
                {t("chat.askReview")}
              </button>
            </div>
            {onCollapse && (
              <button
                type="button"
                className="ask-collapse-button"
                onClick={onCollapse}
                aria-label={t("chat.askCollapse")}
                title={t("chat.askCollapse")}
              >
                <ChevronDown size={17} aria-hidden="true" />
              </button>
            )}
          </div>
        ) : onCollapse ? (
          <button
            type="button"
            className="ask-collapse-button is-overlay"
            onClick={onCollapse}
            aria-label={t("chat.askCollapse")}
            title={t("chat.askCollapse")}
          >
            <ChevronDown size={17} aria-hidden="true" />
          </button>
        ) : null}

        <div ref={bodyRef} className="ask-questionnaire-body">
          {isReview ? (
            <>
              <h2>{t("chat.askReview")}</h2>
              <div className="ask-questionnaire-review">
                {questionnaire.questions.map((item, index) => {
                  const answer = answers[index];
                  const text = answer?.kind === "custom"
                    ? answer.text
                    : answer?.kind === "options"
                      ? answer.optionIndexes.length > 0
                        ? answer.optionIndexes.map((optionIndex) => item.options[optionIndex]?.label).filter(Boolean).join(", ")
                        : t("chat.askNoSelection")
                      : t("chat.askUnanswered");
                  return (
                    <button key={`${item.header}-${index}`} type="button" onClick={() => setPage(index)} disabled={questionnaire.submitting}>
                      <span>{index + 1}. {item.question}</span>
                      <strong>{text || t("chat.askUnanswered")}</strong>
                      <small>{t("chat.askEdit")}</small>
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              <div className="ask-questionnaire-heading">
                <span>{question.header}</span>
                <small>{t("chat.askQuestionProgress", { current: page + 1, total: questionnaire.questions.length })}</small>
              </div>
              <h2>{question.question}</h2>
              <div className={`ask-questionnaire-options${question.multiSelect ? " is-multi" : ""}`}>
                {question.options.map((option, optionIndex) => {
                  const selected = currentAnswer?.kind === "options" && currentAnswer.optionIndexes.includes(optionIndex);
                  return (
                    <button
                      key={`${option.label}-${optionIndex}`}
                      type="button"
                      className={selected ? "is-selected" : undefined}
                      onClick={() => {
                        if (!question.multiSelect) {
                          const answer: AskQuestionnaireAnswer = { kind: "options", optionIndexes: [optionIndex] };
                          if (isSingleQuestion) {
                            submitAnswers([answer]);
                          } else {
                            setAnswer(answer);
                          }
                          return;
                        }
                        const indexes = currentAnswer?.kind === "options" ? currentAnswer.optionIndexes : [];
                        setAnswer({
                          kind: "options",
                          optionIndexes: selected
                            ? indexes.filter((value) => value !== optionIndex)
                            : [...indexes, optionIndex],
                        });
                      }}
                      disabled={questionnaire.submitting}
                    >
                      <span className="ask-questionnaire-choice">{selected ? "✓" : ""}</span>
                      <span><strong>{option.label}</strong><small>{option.description}</small></span>
                      {option.preview && <pre>{normalizeAskQuestionnairePreview(option.preview)}</pre>}
                    </button>
                  );
                })}
                <textarea
                  data-ask-focus="custom-answer"
                  value={currentAnswer?.kind === "custom" ? currentAnswer.text : ""}
                  onChange={(event) => setAnswer({ kind: "custom", text: event.target.value })}
                  placeholder={t("chat.askCustomPlaceholder")}
                  aria-label={t("chat.askCustomPlaceholder")}
                  disabled={questionnaire.submitting}
                />
              </div>
            </>
          )}
          {questionnaire.error && <div className="ask-questionnaire-error">{questionnaire.error}</div>}
        </div>

        <div className="ask-questionnaire-actions">
          <button type="button" onClick={cancel} disabled={questionnaire.submitting}>{t("chat.cancel")}</button>
          <div>
            {page > 0 && <button type="button" onClick={() => setPage((value) => value - 1)} disabled={questionnaire.submitting}>{t("chat.askPrevious")}</button>}
            {isReview ? (
              <button
                type="button"
                className="is-primary"
                disabled={questionnaire.submitting || answers.some((answer, index) => !isAnswerComplete(answer, index))}
                onClick={() => submitAnswers(answers as AskQuestionnaireAnswer[])}
              >
                {questionnaire.submitting ? t("chat.askSubmitting") : t("chat.askSubmit")}
              </button>
            ) : isSingleQuestion ? (
              <button
                type="button"
                className="is-primary"
                disabled={questionnaire.submitting || !canContinue}
                onClick={() => currentAnswer && submitAnswers([currentAnswer])}
              >
                {questionnaire.submitting ? t("chat.askSubmitting") : t("chat.askSubmit")}
              </button>
            ) : (
              <button
                type="button"
                className="is-primary"
                disabled={questionnaire.submitting || !canContinue}
                onClick={() => setPage((value) => value + 1)}
              >
                {page === questionnaire.questions.length - 1 ? t("chat.askReview") : t("chat.askNext")}
              </button>
            )}
          </div>
        </div>
    </div>
  );
}
