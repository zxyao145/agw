import { createRoot } from "react-dom/client";
import type { AsyncQuestionAnswerInput, AsyncQuestionCard as Card } from "@agw/execution-core";
import { AsyncQuestionCard } from "../src/ui-web/components/message/async-question-card";

const root = createRoot(document.getElementById("root")!);
const submissions: AsyncQuestionAnswerInput[] = [];

function render(card: Card) {
  root.render(
    <AsyncQuestionCard
      key={card.cardId}
      asyncQuestion={card}
      onAnswer={async (input) => {
        submissions.push(input);
        return true;
      }}
    />,
  );
}

declare global {
  interface Window {
    questions: { render: typeof render; submissions: AsyncQuestionAnswerInput[] };
  }
}

window.questions = { render, submissions };
