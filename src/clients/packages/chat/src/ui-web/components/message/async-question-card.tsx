"use client";

import { useAsyncQuestion } from "@agw/chat-runtime/react";
import type {
  AsyncQuestionAnswerInput,
  AsyncQuestionCard as AsyncQuestionCardModel,
} from "@agw/execution-core";
import { HumanInteractionQuestions } from "./human-interaction-questions";
import { HumanInteractionQuestionResultView } from "./human-interaction-question-result";

type AsyncQuestionCardProps = {
  asyncQuestion: AsyncQuestionCardModel;
  onAnswer?: (input: AsyncQuestionAnswerInput) => Promise<boolean>;
};

export function AsyncQuestionCard({ asyncQuestion, onAnswer }: AsyncQuestionCardProps) {
  const { result, form } = useAsyncQuestion(asyncQuestion, onAnswer);
  return (
    <div className="mx-4 max-w-full">
      {result ? (
        <HumanInteractionQuestionResultView result={result} />
      ) : (
        <HumanInteractionQuestions {...form} />
      )}
    </div>
  );
}
