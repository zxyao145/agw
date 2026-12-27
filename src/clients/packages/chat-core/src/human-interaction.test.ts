import assert from "node:assert/strict";
import test from "node:test";

import {
  buildQuestionResponse,
  createQuestionSelections,
  getHumanInteractionQuestionResult,
  getPendingInteraction,
  parseAsyncQuestionCard,
  parseHumanInteractionModeChange,
  parseHumanInteractionQuestions,
  parseHumanInteractionQuestionResult,
  toAsyncQuestionFormQuestions,
} from "./human-interaction";

test("parseHumanInteractionModeChange accepts supported modes only", () => {
  assert.deepEqual(parseHumanInteractionModeChange({ mode: "execute" }), { mode: "execute" });
  assert.deepEqual(parseHumanInteractionModeChange({ mode: "plan" }), { mode: "plan" });
  assert.equal(parseHumanInteractionModeChange({ mode: "review" }), null);
  assert.equal(parseHumanInteractionModeChange(null), null);
});

test("parseAsyncQuestionCard preserves question order, repeated titles and status updates", () => {
  const questions = [
    { title: "Choose a branch", options: ["main", "release"] },
    { title: "Choose a branch", options: null },
  ];
  for (const status of ["pending", "sending", "answered", "cancelled"] as const) {
    assert.deepEqual(
      parseAsyncQuestionCard({
        cardId: "card-1",
        sourceTurnId: "turn-1",
        questions,
        status,
        answers: status === "answered" ? ["main", "hotfix"] : null,
      }),
      {
        cardId: "card-1",
        sourceTurnId: "turn-1",
        questions,
        status,
        answers: status === "answered" ? ["main", "hotfix"] : null,
      },
    );
  }
  assert.equal(parseAsyncQuestionCard({ cardId: "card-1", status: "pending", questions }), null);
});

test("async question form responses retain answers for repeated titles in order", () => {
  const card = parseAsyncQuestionCard({
    cardId: "card-1",
    sourceTurnId: "turn-1",
    questions: [
      { title: "Choose a branch", options: ["main", "release"] },
      { title: "Choose a branch" },
    ],
    status: "pending",
  });
  assert.ok(card);
  const questions = toAsyncQuestionFormQuestions(card);
  const selections = createQuestionSelections(questions);
  selections[questions[0]!.id!]!.selected = ["release"];
  selections[questions[1]!.id!]!.otherText = "hotfix";
  const response = buildQuestionResponse(questions, selections, { useQuestionIds: true });
  assert.ok(response);
  assert.deepEqual(
    questions.map((question) => response.answers[question.id!]),
    ["release", "hotfix"],
  );
});

test("parseHumanInteractionQuestionResult preserves question order and answers", () => {
  const result = parseHumanInteractionQuestionResult(
    JSON.stringify({
      questions: [
        { question: "Which database?", header: "Database", options: [] },
        { question: "Which runtime?", header: "Runtime", options: [] },
      ],
      answers: {
        "Which runtime?": "Node.js",
        "Which database?": "PostgreSQL",
      },
      cancelled: false,
    }),
  );

  assert.deepEqual(result, {
    cancelled: false,
    items: [
      { question: "Which database?", answer: "PostgreSQL" },
      { question: "Which runtime?", answer: "Node.js" },
    ],
  });
});

test("getHumanInteractionQuestionResult reads a cancelled function result", () => {
  const result = getHumanInteractionQuestionResult([
    {
      messageId: "result-1",
      role: "tool",
      contents: [
        {
          type: "FunctionResultContent",
          content: {
            questions: [{ question: "Continue?" }],
            answers: {},
            cancelled: true,
          },
        },
      ],
    },
  ]);

  assert.deepEqual(result, {
    cancelled: true,
    items: [{ question: "Continue?", answer: null }],
  });
});

test("parseHumanInteractionQuestionResult rejects missing answers and invalid JSON", () => {
  assert.equal(
    parseHumanInteractionQuestionResult({
      questions: [{ question: "Which database?" }],
      answers: {},
    }),
    null,
  );
  assert.equal(parseHumanInteractionQuestionResult("not-json"), null);
});

test("question parsing preserves optional identity and defaults interaction flags", () => {
  assert.deepEqual(
    parseHumanInteractionQuestions({
      questions: [
        {
          id: "choice-id",
          question: "Which target?",
          header: "Target",
          options: [],
          multiSelect: false,
          allowOther: false,
          secret: true,
        },
        {
          question: "Which mode?",
          header: "Mode",
          options: [
            { label: "Plan", description: "Plan the work" },
            { label: "Execute", description: "Run the work" },
          ],
        },
      ],
    }),
    [
      {
        id: "choice-id",
        question: "Which target?",
        header: "Target",
        options: [],
        multiSelect: false,
        allowOther: false,
        secret: true,
      },
      {
        question: "Which mode?",
        header: "Mode",
        options: [
          { label: "Plan", description: "Plan the work" },
          { label: "Execute", description: "Run the work" },
        ],
        multiSelect: false,
        allowOther: true,
        secret: false,
      },
    ],
  );
});

test("question responses accept free text and enforce allowOther", () => {
  const [freeText, optionsQuestion] = parseHumanInteractionQuestions({
    questions: [
      { question: "Database?", header: "Database", options: [] },
      {
        question: "Continue?",
        header: "Continue",
        options: [
          { label: "Yes", description: "Proceed" },
          { label: "No", description: "Stop" },
        ],
        allowOther: false,
      },
    ],
  })!;
  const selections = createQuestionSelections([freeText, optionsQuestion]);
  selections[freeText.question]!.otherText = "PostgreSQL";
  selections[optionsQuestion.question]!.otherSelected = true;
  selections[optionsQuestion.question]!.otherText = "Maybe";
  assert.equal(buildQuestionResponse([freeText, optionsQuestion], selections), null);

  selections[optionsQuestion.question]!.selected = ["Yes"];
  assert.deepEqual(buildQuestionResponse([freeText, optionsQuestion], selections), {
    answers: { "Database?": "PostgreSQL", "Continue?": "Yes" },
  });
});

test("pending question parsing includes execution identity", () => {
  const request = getPendingInteraction({
    messageId: "interaction-request-1",
    contents: [],
    additionalProperties: {
      type: "interaction-request",
      interaction: {
        kind: "user-input",
        interactionId: "interaction-1",
        inputKind: "questions",
        prompt: "Answer the questions",
        source: { executionId: "execution-1", callId: "call-1" },
        payload: {
          questions: [{ question: "Database?", header: "Database", options: [], secret: true }],
        },
      },
    },
  });

  assert.equal(request?.source.executionId, "execution-1");
  assert.equal(request?.questions?.[0]?.secret, true);
});

test("question result exposes its function call identity", () => {
  const result = getHumanInteractionQuestionResult([
    {
      messageId: "result-1",
      role: "tool",
      contents: [
        {
          type: "FunctionResultContent",
          content: {
            questions: [{ question: "Database?" }],
            answers: { "Database?": "PostgreSQL" },
            cancelled: false,
          },
          additionalProperties: { callId: "call-1" },
        },
      ],
    },
  ]);

  assert.equal(result?.callId, "call-1");
});
