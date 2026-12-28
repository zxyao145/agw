import * as React from "react";
import {
  getHumanInteractionQuestionKey,
  toAsyncQuestionFormQuestions,
  type HumanInteractionQuestionResponse,
  type HumanInteractionQuestionResult,
} from "@agw/chat-core";
import type { AsyncQuestionAnswerInput, AsyncQuestionCard } from "@agw/execution-core";

export function useAsyncQuestion(
  card: AsyncQuestionCard,
  onAnswer?: (input: AsyncQuestionAnswerInput) => Promise<boolean>,
) {
  // 题目在首次发布时确定。后续进度更新保留已填写的内容。
  // Questions are fixed at publication. Keep the user's selections through progress updates.
  const questions = React.useMemo(
    () => toAsyncQuestionFormQuestions(card),
    [card.sourceTurnId, card.cardId],
  );
  const [submitting, setSubmitting] = React.useState(false);
  React.useEffect(() => {
    if (card.status !== "pending") setSubmitting(false);
  }, [card.status]);

  const sending = submitting || card.status === "sending";
  const disabled = sending || !onAnswer;
  const submit = async (response: HumanInteractionQuestionResponse | null) => {
    if (!onAnswer || disabled) return;
    setSubmitting(true);
    const accepted = await onAnswer({
      sourceTurnId: card.sourceTurnId,
      cardId: card.cardId,
      cancelled: response === null,
      answers: response
        ? questions.map((question) => response.answers[getHumanInteractionQuestionKey(question)]!)
        : null,
    });
    if (!accepted) setSubmitting(false);
  };

  const result: HumanInteractionQuestionResult | null =
    card.status === "answered" || card.status === "cancelled"
      ? {
          cancelled: card.status === "cancelled",
          items: card.questions.map(({ title }, index) => ({
            question: title,
            answer: card.answers?.[index] ?? null,
          })),
        }
      : null;
  return {
    result,
    form: {
      request: {
        interactionId: card.cardId,
        questions,
        prompt: sending ? "Sending answer…" : "You can answer Codex now or later.",
      },
      disabled,
      useQuestionIds: true,
      onSubmit: (response: HumanInteractionQuestionResponse) => void submit(response),
      onCancel: () => void submit(null),
    },
  };
}
