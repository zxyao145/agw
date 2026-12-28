import { MessageContentType, type AiMessage } from "@agw/api";
import {
  getMessageStreamingScopeId,
  type AsyncQuestionCard,
  type InteractionRequest,
  type InteractionResponse,
  type InteractionSource,
  type WorkflowGateChoice,
} from "@agw/execution-core";

export type HumanInteractionQuestionOption = {
  label: string;
  description: string;
  preview?: string;
};

export type HumanInteractionQuestion = {
  id?: string;
  question: string;
  header: string;
  options: HumanInteractionQuestionOption[];
  multiSelect: boolean;
  allowOther: boolean;
  secret: boolean;
};

export type HumanInteractionQuestionAnnotation = { preview?: string; notes?: string };
export type HumanInteractionQuestionResponse = {
  answers: Record<string, string>;
  annotations?: Record<string, HumanInteractionQuestionAnnotation>;
};
export type HumanInteractionModeChange = { mode: "plan" | "execute" };
export type HumanInteractionModeChangeResponse = { confirmed: true };
export type HumanInteractionQuestionResultItem = { question: string; answer: string | null };
export type HumanInteractionQuestionResult = {
  cancelled: boolean;
  items: HumanInteractionQuestionResultItem[];
  callId?: string;
};

export { readAsyncQuestionCard as parseAsyncQuestionCard } from "@agw/execution-core";

export function getSecretQuestionNames(questions: readonly HumanInteractionQuestion[]): string[] {
  return questions.filter((question) => question.secret).map((question) => question.question);
}

export function getQuestionAnswerText(
  item: HumanInteractionQuestionResultItem,
  cancelled: boolean,
  secretQuestions: readonly string[],
): string | null {
  if (cancelled) return "No answer — request cancelled";
  return secretQuestions.includes(item.question) ? "******" : item.answer;
}

export type PendingInteraction = InteractionRequest & {
  turnId?: string;
  streamingScopeId?: string;
  questions?: HumanInteractionQuestion[];
  modeChange?: HumanInteractionModeChange;
};

export type PendingReplyInteraction = PendingInteraction & {
  kind: "user-input";
  inputKind: "reply";
};

export function isReplyRequest(
  interaction: PendingInteraction,
): interaction is PendingReplyInteraction {
  return interaction.kind === "user-input" && interaction.inputKind === "reply";
}

export function getActiveReplyRequest(
  requests: readonly PendingReplyInteraction[],
  selectedInteractionId: string | null,
): PendingReplyInteraction | null {
  return (
    requests.find((request) => request.interactionId === selectedInteractionId) ??
    requests[0] ??
    null
  );
}

export function getReplyMessage(request: PendingReplyInteraction | null): string | null {
  const payload = request?.payload;
  return isRecord(payload) && typeof payload.message === "string" ? payload.message : null;
}

export type SimpleUserInput = {
  inputKind: "confirm" | "select" | "input" | "editor";
  message?: string;
  options: string[];
  placeholder?: string;
  prefill?: string;
};

/** Pi's extension UI payload retains its SDK field names. */
export function parseSimpleUserInput(inputKind: string, payload: unknown): SimpleUserInput | null {
  if (!isRecord(payload) || !["confirm", "select", "input", "editor"].includes(inputKind))
    return null;
  return {
    inputKind: inputKind as SimpleUserInput["inputKind"],
    message: readOptionalString(payload.Message),
    options: Array.isArray(payload.Options)
      ? payload.Options.filter((value): value is string => typeof value === "string")
      : [],
    placeholder: readOptionalString(payload.Placeholder),
    prefill: typeof payload.Prefill === "string" ? payload.Prefill : undefined,
  };
}

export type AgentflowCheckpointMessage = {
  occurrenceId: string;
  nodeId: string;
  nodePath: string;
  name: string;
};
export type AgentflowCheckpointMarkerInfo = {
  nodeId: string;
  nodePath: string;
  name: string;
  messageId: string;
};
export type AgentflowCheckpointAvailability = {
  occurrenceId: string;
  agentflowId: string;
  boundarySequence: number;
  available: boolean;
  markers: AgentflowCheckpointMarkerInfo[];
};

export const OTHER_OPTION_VALUE = "__agw_other_option__";
export type HumanInteractionQuestionSelection = {
  selected: string[];
  otherSelected: boolean;
  otherText: string;
};
export type HumanInteractionQuestionSelections = Record<string, HumanInteractionQuestionSelection>;

export function getHumanInteractionQuestionKey(question: HumanInteractionQuestion): string {
  return question.id ?? question.question;
}

export function toAsyncQuestionFormQuestions(card: AsyncQuestionCard): HumanInteractionQuestion[] {
  return card.questions.map((question, index) => ({
    id: `${card.cardId}:${index}`,
    question: question.title,
    header: `Question ${index + 1}`,
    options: (question.options ?? []).map((label) => ({ label, description: "" })),
    multiSelect: false,
    allowOther: true,
    secret: false,
  }));
}

export function parseHumanInteractionQuestions(
  payload: unknown,
): HumanInteractionQuestion[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.questions)) return null;
  if (payload.questions.length < 1 || payload.questions.length > 4) return null;

  const questions: HumanInteractionQuestion[] = [];
  const questionTexts = new Set<string>();
  for (const value of payload.questions) {
    if (!isRecord(value)) return null;
    const question = readRequiredString(value.question);
    const header = readRequiredString(value.header);
    const id = readOptionalString(value.id);
    if (
      !question ||
      !header ||
      questionTexts.has(question) ||
      !Array.isArray(value.options) ||
      (value.id != null && (typeof value.id !== "string" || id === undefined)) ||
      (value.allowOther !== undefined && typeof value.allowOther !== "boolean") ||
      (value.secret !== undefined && typeof value.secret !== "boolean")
    ) {
      return null;
    }
    if (value.options.length > 4 || (value.options.length > 0 && value.options.length < 2))
      return null;

    const options: HumanInteractionQuestionOption[] = [];
    const optionLabels = new Set<string>();
    for (const optionValue of value.options) {
      if (!isRecord(optionValue)) return null;
      const label = readRequiredString(optionValue.label);
      const description = readRequiredString(optionValue.description);
      if (!label || !description || optionLabels.has(label)) return null;
      optionLabels.add(label);
      const preview = readOptionalString(optionValue.preview);
      options.push({ label, description, ...(preview ? { preview } : {}) });
    }

    questionTexts.add(question);
    questions.push({
      ...(id === undefined ? {} : { id }),
      question,
      header,
      options,
      multiSelect: value.multiSelect === true,
      allowOther: value.allowOther !== false,
      secret: value.secret === true,
    });
  }
  return questions;
}

export function parseHumanInteractionModeChange(
  payload: unknown,
): HumanInteractionModeChange | null {
  return isRecord(payload) && (payload.mode === "plan" || payload.mode === "execute")
    ? { mode: payload.mode }
    : null;
}

export function getResolvedInteractionId(message: AiMessage): string | null {
  const properties = message.additionalProperties;
  if (
    properties?.type !== "interaction-resolved" ||
    !readRequiredString(properties.turnId) ||
    (properties.status !== "answered" && properties.status !== "cancelled")
  )
    return null;
  return readRequiredString(properties.interactionId);
}

export function getPendingInteraction(message: AiMessage): PendingInteraction | null {
  const properties = message.additionalProperties;
  if (properties?.type !== "interaction-request" || !isRecord(properties.interaction)) return null;
  const interaction = properties.interaction;
  const interactionId = readRequiredString(interaction.interactionId);
  if (!interactionId || typeof interaction.prompt !== "string" || !isRecord(interaction.source))
    return null;
  const source: InteractionSource = {};
  for (const key of [
    "nodeId",
    "nodePath",
    "nodeName",
    "executionId",
    "toolName",
    "callId",
    "providerRequestId",
    "providerScopeId",
  ] as const) {
    const value = readOptionalString(interaction.source[key]);
    if (value !== undefined) source[key] = value;
  }
  const turnId = readOptionalString(properties.turnId);
  const streamingScopeId = getMessageStreamingScopeId(message);
  const common = {
    interactionId,
    prompt: interaction.prompt,
    source,
    ...(turnId ? { turnId } : {}),
    ...(streamingScopeId ? { streamingScopeId } : {}),
  };
  switch (interaction.kind) {
    case "tool-approval":
      return {
        ...common,
        kind: "tool-approval",
        ...(interaction.arguments === undefined ? {} : { arguments: interaction.arguments }),
      };
    case "workflow-gate": {
      const { choices, allowResponseText } = interaction;
      if (
        typeof allowResponseText !== "boolean" ||
        !Array.isArray(choices) ||
        !choices.every(isWorkflowGateChoice)
      )
        return null;
      return {
        ...common,
        kind: "workflow-gate",
        choices,
        allowResponseText,
        ...(typeof interaction.inputPreview === "string"
          ? { inputPreview: interaction.inputPreview }
          : {}),
      };
    }
    case "user-input": {
      const inputKind = readRequiredString(interaction.inputKind);
      if (!inputKind || !("payload" in interaction)) return null;
      const questions =
        inputKind === "questions" ? parseHumanInteractionQuestions(interaction.payload) : null;
      const modeChange =
        inputKind === "mode-change" ? parseHumanInteractionModeChange(interaction.payload) : null;
      return {
        ...common,
        kind: "user-input",
        inputKind,
        payload: interaction.payload,
        ...(questions ? { questions } : {}),
        ...(modeChange ? { modeChange } : {}),
      };
    }
    default:
      return null;
  }
}

export function buildWorkflowGateResponse(
  request: Extract<InteractionRequest, { kind: "workflow-gate" }>,
  choiceId?: string,
  text?: string,
): Extract<InteractionResponse, { kind: "workflow-gate" }> {
  const { kind, interactionId, allowResponseText } = request;
  if (choiceId === undefined) return { kind, interactionId, approved: false };
  const responseText = allowResponseText ? text?.trim() : undefined;
  return {
    kind,
    interactionId,
    approved: true,
    choiceId,
    ...(responseText ? { responseText } : {}),
  };
}

export function getAgentflowCheckpointMessage(
  message: AiMessage,
): AgentflowCheckpointMessage | null {
  const properties = message.additionalProperties;
  if (properties?.type !== "agentflow-checkpoint") return null;
  const occurrenceId = readOptionalString(properties.checkpointOccurrenceId);
  const nodeId = readOptionalString(properties.nodeId);
  if (!occurrenceId || !nodeId) return null;
  return {
    occurrenceId,
    nodeId,
    nodePath: readOptionalString(properties.nodePath) ?? nodeId,
    name:
      readOptionalString(properties.checkpointName) ??
      readOptionalString(message.contents[0]?.content) ??
      "Checkpoint",
  };
}

export function matchesHumanInteractionCall(
  message: AiMessage,
  target: Pick<PendingInteraction, "source" | "streamingScopeId">,
): boolean {
  if (!target.source.callId) return false;
  if (target.streamingScopeId && message.streamingScopeId !== target.streamingScopeId) return false;
  const nodePath = message.additionalProperties?.nodePath;
  if (target.source.nodePath && typeof nodePath === "string" && nodePath !== target.source.nodePath)
    return false;
  const executionId = message.additionalProperties?.executionId;
  if (
    target.source.executionId &&
    typeof executionId === "string" &&
    target.source.executionId !== executionId
  ) {
    return false;
  }
  return message.contents.some(
    (content) =>
      content.type === MessageContentType.FunctionCallContent &&
      content.additionalProperties?.callId === target.source.callId,
  );
}

export function hasMatchingHumanInteractionCall(
  messages: readonly AiMessage[],
  target: Pick<PendingInteraction, "source" | "streamingScopeId">,
): boolean {
  return messages.some((message) => matchesHumanInteractionCall(message, target));
}

export function getHumanInteractionQuestionResult(
  messages: readonly AiMessage[],
): HumanInteractionQuestionResult | null {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const contents = messages[messageIndex]?.contents ?? [];
    for (let contentIndex = contents.length - 1; contentIndex >= 0; contentIndex -= 1) {
      const content = contents[contentIndex];
      if (content?.type === MessageContentType.FunctionResultContent) {
        const result = parseHumanInteractionQuestionResult(content.content);
        if (!result) return null;
        const callId = readOptionalString(content.additionalProperties?.callId);
        return callId ? { ...result, callId } : result;
      }
    }
  }
  return null;
}

export function parseHumanInteractionQuestionResult(
  value: unknown,
): HumanInteractionQuestionResult | null {
  const result = parseRecord(value);
  if (!result || !Array.isArray(result.questions)) return null;
  if (result.questions.length < 1 || result.questions.length > 4) return null;
  const cancelled = result.cancelled === true;
  const answers = isRecord(result.answers) ? result.answers : null;
  if (!cancelled && !answers) return null;

  const items: HumanInteractionQuestionResultItem[] = [];
  const questionTexts = new Set<string>();
  for (const questionValue of result.questions) {
    if (!isRecord(questionValue)) return null;
    const question = readRequiredString(questionValue.question);
    if (!question || questionTexts.has(question)) return null;
    const answer = cancelled ? null : readQuestionAnswer(answers?.[question]);
    if (!cancelled && !answer) return null;
    questionTexts.add(question);
    items.push({ question, answer });
  }
  return { cancelled, items };
}

export function createQuestionSelections(
  questions: readonly HumanInteractionQuestion[],
): HumanInteractionQuestionSelections {
  return Object.fromEntries(
    questions.map((question) => [
      getHumanInteractionQuestionKey(question),
      { selected: [], otherSelected: false, otherText: "" },
    ]),
  );
}

export type BuildQuestionResponseOptions = { useQuestionIds?: boolean };

export function buildQuestionResponse(
  questions: readonly HumanInteractionQuestion[],
  selections: HumanInteractionQuestionSelections,
  options: BuildQuestionResponseOptions = {},
): HumanInteractionQuestionResponse | null {
  const answers: Record<string, string> = {};
  const annotations: NonNullable<HumanInteractionQuestionResponse["annotations"]> = {};
  for (const question of questions) {
    const selectionKey = getHumanInteractionQuestionKey(question);
    const selection = selections[selectionKey];
    if (!selection) return null;
    const answerKey = options.useQuestionIds ? selectionKey : question.question;
    if (question.options.length === 0) {
      const text = selection.otherText.trim();
      if (!text) return null;
      answers[answerKey] = text;
      continue;
    }
    const selectedLabels = question.options
      .map((option) => option.label)
      .filter((label) => selection.selected.includes(label));
    const otherText =
      question.allowOther && selection.otherSelected ? selection.otherText.trim() : "";
    const values = [...selectedLabels, ...(otherText ? [otherText] : [])];
    if (values.length === 0) return null;
    answers[answerKey] = question.multiSelect ? values.join(", ") : values[0]!;
    if (!question.multiSelect && selectedLabels.length === 1) {
      const preview = question.options.find(
        (option) => option.label === selectedLabels[0],
      )?.preview;
      if (preview) annotations[answerKey] = { preview };
    }
  }
  return {
    answers,
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}

function parseRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWorkflowGateChoice(value: unknown): value is WorkflowGateChoice {
  return isRecord(value) && typeof value.choiceId === "string" && typeof value.label === "string";
}

function readRequiredString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readQuestionAnswer(value: unknown): string | null {
  const single = readRequiredString(value);
  if (single) return single;
  if (!Array.isArray(value) || value.length === 0) return null;
  const values = value.map(readRequiredString);
  return values.every((item): item is string => item !== null) ? values.join(", ") : null;
}
