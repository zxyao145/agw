import { fireEvent, render } from "@testing-library/react-native";
import React from "react";
import type { AiMessage } from "@agw/api";
import { NativeConversationHistoryHost } from "@agw/chat-native/conversation";

test("Mobile answers two Codex questions in order and shows the answers on the original card", async () => {
  const card = {
    cardId: "call_1",
    sourceTurnId: "turn-1",
    status: "pending",
    questions: [
      { title: "Where to show it?", options: ["Favorites", "Both groups"] },
      { title: "Save where?" },
    ],
  };
  const message: AiMessage = {
    messageId: "message-1",
    role: "assistant",
    contents: [],
    additionalProperties: { type: "async-question", asyncQuestion: card },
  };
  const submissions: unknown[] = [];
  const view = await render(
    <NativeConversationHistoryHost
      messages={[message]}
      onAsyncQuestionAnswer={async (input) => {
        submissions.push(input);
        return true;
      }}
    />,
  );
  await fireEvent.press(view.getByText("Both groups"));
  await fireEvent.press(view.getByText("Next"));
  await fireEvent.changeText(view.getByLabelText("Save where?"), "Server");
  await fireEvent.press(view.getByText("Submit answers"));
  const answers = ["Both groups", "Server"];
  expect(submissions).toEqual([
    { cardId: card.cardId, sourceTurnId: card.sourceTurnId, answers, cancelled: false },
  ]);
  await view.rerender(
    <NativeConversationHistoryHost
      messages={[
        {
          ...message,
          additionalProperties: {
            type: "async-question",
            asyncQuestion: { ...card, answers, status: "answered" },
          },
        },
      ]}
    />,
  );
  expect(view.queryByText("Submit answers")).toBeNull();
  expect(view.getByText("Server")).toBeTruthy();
});
