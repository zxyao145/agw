import assert from "node:assert/strict";
import test from "node:test";
import { setupDomEnvironment } from "@agw/test-harness";
import type {
  AsyncQuestionAnswerInput,
  AsyncQuestionCard as AsyncQuestionCardModel,
} from "@agw/execution-core";

const { React, fireEvent, render, screen, waitFor } = await setupDomEnvironment();
const { AsyncQuestionCard } = await import("./async-question-card.tsx");

function card(
  status: AsyncQuestionCardModel["status"],
  answers?: string[] | null,
): AsyncQuestionCardModel {
  return {
    cardId: "card-1",
    sourceTurnId: "turn-1",
    questions: [
      { title: "Choose a branch", options: ["main", "release"] },
      { title: "Choose a branch", options: null },
    ],
    status,
    ...(answers === undefined ? {} : { answers }),
  };
}

test("pending async questions submit repeated titles in the original order", async () => {
  const submitted: AsyncQuestionAnswerInput[] = [];
  render(
    React.createElement(AsyncQuestionCard, {
      asyncQuestion: card("pending"),
      onAnswer: async (input: AsyncQuestionAnswerInput) => {
        submitted.push(input);
        return true;
      },
    }),
  );

  fireEvent.click(screen.getByRole("radio", { name: "main" }));
  fireEvent.click(screen.getByRole("button", { name: "Next question" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Choose a branch" }), {
    target: { value: "hotfix" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Submit answers" }));

  assert.deepEqual(submitted, [
    {
      sourceTurnId: "turn-1",
      cardId: "card-1",
      answers: ["main", "hotfix"],
      cancelled: false,
    },
  ]);
});

test("sending async questions disable answers while the runtime confirms them", () => {
  render(
    React.createElement(AsyncQuestionCard, {
      asyncQuestion: card("sending"),
      onAnswer: async () => true,
    }),
  );

  assert.ok(screen.getByText("Sending answer…"));
  assert.equal((screen.getByRole("radio", { name: "main" }) as HTMLButtonElement).disabled, true);
  assert.equal(
    (screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled,
    true,
  );
  assert.equal(
    (screen.getByRole("button", { name: "Submit answers" }) as HTMLButtonElement).disabled,
    true,
  );
});

test("pending async questions submit cancellation without answers", async () => {
  const submitted: AsyncQuestionAnswerInput[] = [];
  render(
    React.createElement(AsyncQuestionCard, {
      asyncQuestion: card("pending"),
      onAnswer: async (input: AsyncQuestionAnswerInput) => {
        submitted.push(input);
        return true;
      },
    }),
  );

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  assert.deepEqual(submitted, [
    {
      sourceTurnId: "turn-1",
      cardId: "card-1",
      answers: null,
      cancelled: true,
    },
  ]);
});

test("a failed async question submission re-enables the form", async () => {
  render(
    React.createElement(AsyncQuestionCard, {
      asyncQuestion: card("pending"),
      onAnswer: async () => false,
    }),
  );

  fireEvent.click(screen.getByRole("radio", { name: "main" }));
  fireEvent.click(screen.getByRole("button", { name: "Next question" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Choose a branch" }), {
    target: { value: "hotfix" },
  });
  const submit = screen.getByRole("button", { name: "Submit answers" }) as HTMLButtonElement;
  fireEvent.click(submit);

  await waitFor(() => assert.equal(submit.disabled, false));
});

test("resolved async questions show their original titles and answers without an input form", () => {
  render(
    React.createElement(AsyncQuestionCard, {
      asyncQuestion: card("answered", ["main", "hotfix"]),
    }),
  );

  assert.equal(screen.getAllByText("Choose a branch").length, 2);
  assert.ok(screen.getByText("main"));
  assert.ok(screen.getByText("hotfix"));
  assert.equal(screen.queryByRole("button", { name: "Submit answers" }), null);
});

test("cancelled async questions show the original questions in a resolved card", () => {
  render(
    React.createElement(AsyncQuestionCard, {
      asyncQuestion: card("cancelled", null),
    }),
  );

  assert.equal(screen.getAllByText("Choose a branch").length, 2);
  assert.equal(screen.getAllByText("No answer — request cancelled").length, 2);
  assert.equal(screen.queryByRole("button", { name: "Submit answers" }), null);
});
