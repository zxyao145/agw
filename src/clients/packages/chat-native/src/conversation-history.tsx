import {
  getQuestionAnswerText,
  isReplyRequest,
  parseSimpleUserInput,
  type SimpleUserInput,
} from "@agw/chat-core";
import * as React from "react";
import { useAsyncQuestion, useWorkSummary } from "@agw/chat-runtime/react";
import { Image as ExpoImage } from "expo-image";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Flag,
  Link as LinkIcon,
  RotateCcw,
  ShieldCheck,
  Wrench,
  X,
} from "lucide-react-native";
import {
  ActivityIndicator,
  FlatList,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { EnrichedMarkdownText, type MarkdownStyle } from "react-native-enriched-markdown";

import {
  buildQuestionResponse,
  buildWorkflowGateResponse,
  createAutoScrollState,
  createConversationRenderModelBuilder,
  formatWorkedDuration,
  createQuestionSelections,
  getHumanInteractionQuestionKey,
  normalizeMathDelimiters,
  updateAutoScrollState,
  type ConversationRenderItem,
  type HumanInteractionQuestionResponse,
  type HumanInteractionQuestionResult,
  type AgentflowCheckpointAvailability,
  type HumanInteractionQuestion,
  type HumanInteractionQuestionSelections,
  type PendingInteraction,
  type PresentedContent,
  type PresentedMessage,
} from "@agw/chat-core";
import type {
  AsyncQuestionAnswerInput,
  AsyncQuestionCard,
  PermissionMode,
  InteractionResponse,
  ApprovalScope,
} from "@agw/execution-core";

import {
  getExecutionReconnectProgress,
  type ExecutionReconnectState,
} from "./native-execution-session";

import { padInlineCode } from "./native-markdown";
import { defaultNativeChatTheme, type NativeChatTheme } from "./theme";

export type NativeHumanResponse = InteractionResponse;

export type NativeConversationHistoryHandle = {
  scrollToBottom(): void;
  scrollToTop(): void;
};

export type NativeConversationHistoryProps = {
  onLinkPress?: (href: string) => void;
  onLoadOlder?: () => void;
  loadingOlder?: boolean;
  onRetry?: () => void;
  items: ConversationRenderItem[];
  conversationKey?: string;
  loading?: boolean;
  reconnectState?: ExecutionReconnectState | null;
  error?: string | null;
  permissionMode?: PermissionMode;
  showCheckpointResume?: boolean;
  checkpointResumeDisabled?: boolean;
  onCheckpointResume?: (occurrenceId: string) => void;
  onHumanResponse?: (response: NativeHumanResponse) => void;
  onAsyncQuestionAnswer?: (input: AsyncQuestionAnswerInput) => Promise<boolean>;
  secretQuestionsByCallId?: Readonly<Record<string, readonly string[]>>;
  theme?: NativeChatTheme;
};

export type NativeConversationHistoryHostProps = Omit<NativeConversationHistoryProps, "items"> & {
  historyTurns?: readonly import("@agw/api").ConversationHistoryTurn[];
  isCurrentTurnActive?: boolean;
  messages: import("@agw/api").AiMessage[];
  activeAgentId?: string | null;
  agentResultFormats?: readonly import("@agw/chat-core").AgentResultFormat[];
  pendingInteractions?: PendingInteraction[];
  checkpointAvailability?: AgentflowCheckpointAvailability[];
};

export const NativeConversationHistoryHost = React.forwardRef<
  NativeConversationHistoryHandle,
  NativeConversationHistoryHostProps
>(function NativeConversationHistoryHost(
  {
    messages,
    historyTurns,
    pendingInteractions,
    checkpointAvailability,
    activeAgentId,
    agentResultFormats,
    isCurrentTurnActive = false,
    secretQuestionsByCallId,
    ...props
  },
  ref,
) {
  const active = isCurrentTurnActive || props.loading === true || props.reconnectState != null;
  const buildRenderModel = React.useMemo(createConversationRenderModelBuilder, []);
  const renderOptions = React.useMemo(
    () => ({
      isCurrentTurnActive: active,
      historyTurns,
      activeAgentId,
      agentResultFormats,
      pendingInteractions,
      checkpointAvailability,
      collapseToolRuns: false,
    }),
    [
      active,
      historyTurns,
      checkpointAvailability,
      pendingInteractions,
      activeAgentId,
      agentResultFormats,
    ],
  );
  const items = React.useMemo(
    () => buildRenderModel(messages, renderOptions).items,
    [buildRenderModel, messages, renderOptions],
  );
  return (
    <NativeConversationHistory
      ref={ref}
      items={items}
      secretQuestionsByCallId={secretQuestionsByCallId}
      {...props}
    />
  );
});

const defaultOpenLink = (href: string): void => void Linking.openURL(href);
const OpenLink = React.createContext(defaultOpenLink);

export const NativeConversationHistory = React.forwardRef<
  NativeConversationHistoryHandle,
  NativeConversationHistoryProps
>(function NativeConversationHistory(
  {
    items: renderItems,
    onLinkPress,
    onLoadOlder,
    loadingOlder,
    onRetry,
    conversationKey,
    loading = false,
    reconnectState = null,
    error = null,
    permissionMode,
    showCheckpointResume = false,
    checkpointResumeDisabled = false,
    onCheckpointResume,
    onHumanResponse,
    onAsyncQuestionAnswer,
    secretQuestionsByCallId,
    theme = defaultNativeChatTheme,
  },
  ref,
) {
  const {
    rows: items,
    expandedKeys,
    toggleWorkSummary,
  } = useWorkSummary(renderItems, conversationKey);
  const reconnectProgress = getExecutionReconnectProgress(reconnectState);
  const listRef = React.useRef<FlatList<ConversationRenderItem>>(null);
  const autoScrollRef = React.useRef(createAutoScrollState());
  const metricsRef = React.useRef({ clientHeight: 0, scrollHeight: 0, scrollTop: 0 });
  const styles = React.useMemo(() => createStyles(theme), [theme]);

  React.useImperativeHandle(
    ref,
    () => ({
      scrollToBottom: () => {
        autoScrollRef.current = {
          ...autoScrollRef.current,
          shouldAutoScroll: true,
        };
        listRef.current?.scrollToEnd({ animated: true });
      },
      scrollToTop: () => listRef.current?.scrollToOffset({ offset: 0, animated: true }),
    }),
    [],
  );

  React.useEffect(() => {
    autoScrollRef.current = createAutoScrollState();
  }, [conversationKey]);

  const handleScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    metricsRef.current = {
      clientHeight: layoutMeasurement.height,
      scrollHeight: contentSize.height,
      scrollTop: contentOffset.y,
    };
    autoScrollRef.current = updateAutoScrollState(autoScrollRef.current, metricsRef.current);
  };

  const handleContentSizeChange = (_width: number, height: number) => {
    metricsRef.current = { ...metricsRef.current, scrollHeight: height };
    if (autoScrollRef.current.shouldAutoScroll && items.length > 0) {
      requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: false }));
    }
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={theme.primary} />
      </View>
    );
  }

  return (
    <OpenLink.Provider value={onLinkPress ?? defaultOpenLink}>
      {items.length === 0 ? (
        <View style={styles.empty}>
          {onLoadOlder ? (
            <Pressable onPress={onLoadOlder} disabled={loadingOlder}>
              <Text style={styles.status}>Load earlier messages</Text>
            </Pressable>
          ) : null}
          <Text style={styles.emptyTitle}>Start a conversation</Text>
          <Text style={styles.emptyText}>
            Choose an agent, then ask Agw to work with the selected project.
          </Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={items}
          maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
          ListHeaderComponent={
            onLoadOlder ? (
              <Pressable
                disabled={loadingOlder}
                onPress={() => {
                  autoScrollRef.current.shouldAutoScroll = false;
                  onLoadOlder();
                }}
              >
                <Text style={styles.status}>
                  {loadingOlder ? "Loading…" : "Load earlier messages"}
                </Text>
              </Pressable>
            ) : null
          }
          keyExtractor={(item) => item.key}
          contentContainerStyle={styles.list}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          onScroll={handleScroll}
          onContentSizeChange={handleContentSizeChange}
          scrollEventThrottle={16}
          renderItem={({ item, index }) => (
            <View>
              {index === 0 ? (
                <View style={styles.datePill}>
                  <Text style={styles.dateText}>Today</Text>
                </View>
              ) : null}
              <NativeRenderItem
                item={item}
                workExpanded={expandedKeys.has(item.key)}
                onWorkToggle={() => {
                  autoScrollRef.current = {
                    ...autoScrollRef.current,
                    shouldAutoScroll: false,
                  };
                  toggleWorkSummary(item.key);
                }}
                permissionMode={permissionMode}
                showCheckpointResume={showCheckpointResume}
                checkpointResumeDisabled={checkpointResumeDisabled}
                onCheckpointResume={onCheckpointResume}
                onHumanResponse={onHumanResponse}
                onAsyncQuestionAnswer={onAsyncQuestionAnswer}
                secretQuestionsByCallId={secretQuestionsByCallId}
                styles={styles}
                theme={theme}
              />
            </View>
          )}
        />
      )}
      {reconnectProgress ? (
        <Text style={styles.status}>
          {reconnectState?.status === "failed"
            ? "Execution connection failed."
            : "Reconnecting to the execution…"}{" "}
          {reconnectProgress.attempt}/{reconnectProgress.total}
        </Text>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {onRetry && (error || reconnectState?.status === "failed") ? (
        <Pressable onPress={onRetry}>
          <Text style={styles.status}>Retry</Text>
        </Pressable>
      ) : null}
    </OpenLink.Provider>
  );
});

function NativeRenderItem({
  item,
  workExpanded,
  onWorkToggle,
  permissionMode,
  showCheckpointResume,
  checkpointResumeDisabled,
  onCheckpointResume,
  onHumanResponse,
  onAsyncQuestionAnswer,
  secretQuestionsByCallId,
  styles,
  theme,
}: {
  item: ConversationRenderItem;
  workExpanded: boolean;
  onWorkToggle: () => void;
  permissionMode?: PermissionMode;
  showCheckpointResume: boolean;
  checkpointResumeDisabled: boolean;
  onCheckpointResume?: (occurrenceId: string) => void;
  onHumanResponse?: (response: NativeHumanResponse) => void;
  onAsyncQuestionAnswer?: (input: AsyncQuestionAnswerInput) => Promise<boolean>;
  secretQuestionsByCallId?: Readonly<Record<string, readonly string[]>>;
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  if (item.type === "work-summary") {
    const Icon = workExpanded ? ChevronDown : ChevronRight;
    const duration = formatWorkedDuration(item.durationMs);
    return (
      <View style={styles.workSummary}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={item.name ? `${item.name} ${duration}` : duration}
          accessibilityState={{ expanded: workExpanded }}
          onPress={onWorkToggle}
          style={styles.workSummaryButton}
        >
          {item.name ? (
            <Text numberOfLines={1} style={styles.workSummaryName}>
              {item.name}
            </Text>
          ) : null}
          <Text style={styles.workSummaryText}>{duration}</Text>
          <Icon color={theme.muted} size={16} />
        </Pressable>
      </View>
    );
  }
  if (item.type === "tool-accordion") {
    return <NativeToolAccordion item={item} styles={styles} theme={theme} />;
  }
  if (item.type === "tool-batch") {
    return (
      <View>
        {item.tools.map((tool) => (
          <NativeToolAccordion
            key={tool.identity}
            item={{
              ...tool,
              type: "tool-accordion",
              key: tool.identity,
              alignment: "left",
              width: "normal",
            }}
            styles={styles}
            theme={theme}
          />
        ))}
      </View>
    );
  }
  if (item.type === "human-interaction-result") {
    return (
      <NativeQuestionResult
        result={item.result}
        secretQuestions={
          item.result.callId ? secretQuestionsByCallId?.[item.result.callId] : undefined
        }
        styles={styles}
        theme={theme}
      />
    );
  }
  if (item.type === "async-question") {
    return (
      <NativeAsyncQuestionCard
        asyncQuestion={item.asyncQuestion}
        onAnswer={onAsyncQuestionAnswer}
        styles={styles}
        theme={theme}
      />
    );
  }
  if (item.type === "human-interaction") {
    return (
      <NativeHumanInteraction
        key={item.request.interactionId}
        request={item.request}
        permissionMode={permissionMode}
        onResponse={onHumanResponse}
        styles={styles}
        theme={theme}
      />
    );
  }
  if (item.type === "tool-state") {
    return <NativeToolState item={item} styles={styles} />;
  }
  if (item.type === "checkpoint") {
    const canResume = item.availability?.available === true && !checkpointResumeDisabled;
    return (
      <View style={styles.specialCard}>
        <View style={styles.specialHeader}>
          <Flag color={theme.primary} size={18} />
          <View style={styles.specialCopy}>
            <Text style={styles.specialTitle}>{item.checkpoint.name}</Text>
            <Text style={styles.specialDescription}>
              Snapshot saved. The workflow continued automatically.
            </Text>
          </View>
          {showCheckpointResume ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Resume from ${item.checkpoint.name}`}
              disabled={!canResume || !onCheckpointResume}
              onPress={() => onCheckpointResume?.(item.checkpoint.occurrenceId)}
              style={[styles.smallButton, (!canResume || !onCheckpointResume) && styles.disabled]}
            >
              <RotateCcw color={theme.ink} size={15} />
              <Text style={styles.smallButtonText}>Resume</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  }
  const message = (
    <NativeMessage
      message={item.message}
      result={item.type === "result"}
      styles={styles}
      theme={theme}
    />
  );
  return item.type === "result" ? (
    <View style={item.hasWorkSummary ? styles.workSummaryResult : styles.resultSection}>
      {message}
    </View>
  ) : (
    message
  );
}

function NativeToolState({
  item,
  styles,
}: {
  item: Extract<ConversationRenderItem, { type: "tool-state" }>;
  styles: ReturnType<typeof createStyles>;
}) {
  const values = item.message.additionalProperties ?? {};
  if (item.stateType === "todo") {
    const todos = Array.isArray(values.items)
      ? (values.items as Array<{ id?: string; title?: string; isComplete?: boolean }>)
      : [];
    return (
      <View style={styles.specialCard}>
        <Text style={styles.specialTitle}>
          Todo · {todos.filter((todo) => todo.isComplete).length}/{todos.length}
        </Text>
        {todos.map((todo, index) => (
          <Text
            key={todo.id ?? String(index)}
            style={[styles.specialDescription, todo.isComplete && styles.completedText]}
          >
            {todo.isComplete ? "✓" : "○"} {todo.title ?? "Todo"}
          </Text>
        ))}
      </View>
    );
  }
  if (item.stateType === "background") {
    const tasks = Array.isArray(values.tasks) ? values.tasks : [];
    return (
      <View style={styles.specialCard}>
        <Text style={styles.specialTitle}>Background tasks</Text>
        <Text style={styles.specialDescription}>{tasks.length} running</Text>
      </View>
    );
  }
  if (item.stateType === "warning") {
    const warning = item.message.contents.find(
      (content) => typeof content.content === "string",
    )?.content;
    return (
      <View style={[styles.specialCard, styles.warningCard]}>
        <Text style={styles.warningText}>
          {typeof warning === "string" ? warning : "A Tool used a fallback."}
        </Text>
      </View>
    );
  }
  return (
    <View style={styles.specialCard}>
      <Text style={styles.specialTitle}>Agent mode</Text>
      <Text style={styles.specialDescription}>
        {typeof values.mode === "string" ? values.mode : "unknown"}
      </Text>
    </View>
  );
}

function NativeMessage({
  message,
  result = false,
  compact = false,
  styles,
  theme,
}: {
  message: PresentedMessage;
  result?: boolean;
  compact?: boolean;
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  const isUser = message.alignment === "right";
  const hasPlan = message.contents.some((content) => content.type === "plan");
  const full = compact || result || hasPlan || message.width === "full";
  const meta = [message.meta?.name, message.meta?.author, message.meta?.model]
    .filter(Boolean)
    .join(" / ");
  return (
    <View style={styles.messageBlock}>
      {meta && !result ? (
        <Text style={[styles.author, isUser && styles.authorUser]}>{meta}</Text>
      ) : null}
      <View
        style={[
          styles.messageRow,
          full ? styles.messageRowFull : isUser ? styles.messageRowUser : styles.messageRowAgent,
        ]}
      >
        <View
          style={[
            styles.bubble,
            isUser ? styles.userBubble : result ? styles.resultBubble : styles.agentBubble,
            full && styles.fullBubble,
            compact && styles.compactBubble,
          ]}
        >
          {result ? (
            <View style={styles.resultHeading}>
              <Text style={styles.resultTitle}>Result</Text>
            </View>
          ) : null}
          {message.contents.map((content, index) => (
            <NativeContent
              key={`${content.type}:${index}`}
              content={content}
              styles={styles}
              theme={theme}
            />
          ))}
        </View>
      </View>
    </View>
  );
}

function NativeContent({
  content,
  styles,
  theme,
}: {
  content: PresentedContent;
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  const open = React.useContext(OpenLink);
  if (content.type === "image") {
    return (
      <ExpoImage source={{ uri: content.uri }} contentFit="contain" style={styles.messageImage} />
    );
  }
  if (content.type === "uri") {
    return (
      <Pressable onPress={() => open(content.uri)} style={styles.linkRow}>
        <LinkIcon color={theme.primary} size={15} />
        <Text numberOfLines={2} style={styles.linkText}>
          {content.name || content.uri}
        </Text>
      </Pressable>
    );
  }
  if (content.type === "error") return <Text style={styles.contentError}>{content.text}</Text>;
  if (content.type === "json") {
    return (
      <Text selectable style={styles.plainText}>
        {content.text}
      </Text>
    );
  }
  if (content.type === "plain") return <Text style={styles.plainText}>{content.text}</Text>;
  if (content.type === "reasoning") {
    return (
      <NativeCollapsibleMarkdown
        value={content.markdown}
        preview={content.preview}
        styles={styles}
        theme={theme}
      />
    );
  }
  if (content.type === "plan") {
    return (
      <View>
        {content.leadingMarkdown ? (
          <NativeMarkdown value={content.leadingMarkdown} theme={theme} />
        ) : null}
        <View style={styles.planCard}>
          <Text style={styles.planTitle}>Plan</Text>
          <NativeMarkdown value={content.markdown} theme={theme} />
        </View>
        {content.trailingMarkdown ? (
          <NativeMarkdown value={content.trailingMarkdown} theme={theme} />
        ) : null}
      </View>
    );
  }
  return <NativeMarkdown value={content.markdown} theme={theme} />;
}

function NativeMarkdown({ value, theme }: { value: string; theme: NativeChatTheme }) {
  const open = React.useContext(OpenLink);
  const markdown = React.useMemo(() => padInlineCode(normalizeMathDelimiters(value)), [value]);
  const markdownStyle = React.useMemo<MarkdownStyle>(
    () => ({
      paragraph: {
        color: theme.ink,
        fontFamily: theme.fontRegular,
        fontSize: 14,
        lineHeight: 21,
        marginBottom: 7,
      },
      h1: { color: theme.ink, fontFamily: theme.fontSemibold, fontSize: 20 },
      h2: { color: theme.ink, fontFamily: theme.fontSemibold, fontSize: 18 },
      h3: { color: theme.ink, fontFamily: theme.fontSemibold, fontSize: 16 },
      strong: { color: theme.ink, fontFamily: theme.fontSemibold, fontWeight: "normal" },
      link: { color: theme.primary, underline: true },
      code: { color: theme.ink, backgroundColor: theme.code, borderColor: "transparent" },
      codeBlock: {
        color: theme.ink,
        backgroundColor: theme.code,
        borderColor: "transparent",
        borderWidth: 0,
        borderRadius: 9,
        padding: 10,
      },
      table: {
        color: theme.ink,
        borderColor: theme.border,
        borderWidth: 1,
        borderRadius: 8,
        headerBackgroundColor: theme.code,
      },
      math: { color: theme.ink, backgroundColor: theme.code, padding: 8 },
      inlineMath: { color: theme.ink },
    }),
    [theme],
  );
  return (
    <EnrichedMarkdownText
      markdown={markdown}
      flavor="github"
      markdownStyle={markdownStyle}
      allowTrailingMargin={false}
      onLinkPress={({ url }) => open(url)}
    />
  );
}

function NativeCollapsibleMarkdown({
  value,
  preview,
  styles,
  theme,
}: {
  value: string;
  preview: string;
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => setOpen((current) => !current)}
      style={styles.reasoningHeader}
    >
      {open ? (
        <ChevronDown color={theme.muted} size={15} />
      ) : (
        <ChevronRight color={theme.muted} size={15} />
      )}
      <View style={styles.collapsibleContent}>
        <NativeMarkdown value={open ? value : preview} theme={theme} />
      </View>
    </Pressable>
  );
}

function NativeToolAccordion({
  item,
  styles,
  theme,
}: {
  item: Extract<ConversationRenderItem, { type: "tool-accordion" }>;
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <View style={styles.toolCard}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((current) => !current)}
        style={styles.toolHeader}
      >
        <Wrench color={theme.primary} size={18} />
        <Text numberOfLines={1} style={styles.toolTitle}>
          {item.toolName}
        </Text>
        {open ? (
          <ChevronDown color={theme.muted} size={18} />
        ) : (
          <ChevronRight color={theme.muted} size={18} />
        )}
      </Pressable>
      {open
        ? item.messages.map((message) => (
            <View key={message.identity} style={styles.toolBody}>
              <NativeMessage message={message} compact styles={styles} theme={theme} />
            </View>
          ))
        : null}
    </View>
  );
}

function NativeQuestionResult({
  result,
  secretQuestions,
  styles,
  theme,
}: {
  result: HumanInteractionQuestionResult;
  secretQuestions?: readonly string[];
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  const [open, setOpen] = React.useState(true);
  return (
    <View style={styles.questionResult}>
      <Pressable onPress={() => setOpen((current) => !current)} style={styles.questionResultHeader}>
        {open ? (
          <ChevronDown color={theme.muted} size={16} />
        ) : (
          <ChevronRight color={theme.muted} size={16} />
        )}
        <CircleHelp color={theme.muted} size={15} />
        <Text style={styles.questionResultTitle}>
          Asked {result.items.length} {result.items.length === 1 ? "question" : "questions"}
        </Text>
      </Pressable>
      {open
        ? result.items.map((item, index) => (
            <View key={`${item.question}-${index}`} style={styles.answerRow}>
              <Text style={styles.answerQuestion}>{item.question}</Text>
              <Text style={styles.answerText}>
                {getQuestionAnswerText(item, result.cancelled, secretQuestions ?? [])}
              </Text>
            </View>
          ))
        : null}
    </View>
  );
}

function NativeAsyncQuestionCard({
  asyncQuestion,
  onAnswer,
  styles,
  theme,
}: {
  asyncQuestion: AsyncQuestionCard;
  onAnswer?: (input: AsyncQuestionAnswerInput) => Promise<boolean>;
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  const { result, form } = useAsyncQuestion(asyncQuestion, onAnswer);
  return result ? (
    <NativeQuestionResult result={result} styles={styles} theme={theme} />
  ) : (
    <NativeQuestions {...form} styles={styles} theme={theme} />
  );
}

function NativeHumanInteraction({
  request,
  permissionMode,
  onResponse,
  styles,
  theme,
}: {
  request: PendingInteraction;
  permissionMode?: PermissionMode;
  onResponse?: (response: NativeHumanResponse) => void;
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  const [responseText, setResponseText] = React.useState("");
  if (isReplyRequest(request)) return null;
  if (request.kind === "user-input" && request.questions) {
    return (
      <NativeQuestions
        request={{ ...request, questions: request.questions }}
        onSubmit={(responseData) =>
          onResponse?.({
            kind: "user-input",
            interactionId: request.interactionId,
            cancelled: false,
            responseData,
          })
        }
        onCancel={() =>
          onResponse?.({
            kind: "user-input",
            interactionId: request.interactionId,
            cancelled: true,
          })
        }
        styles={styles}
        theme={theme}
      />
    );
  }
  if (request.kind === "user-input" && request.modeChange) {
    const mode = request.modeChange.mode === "plan" ? "Plan" : "Execute";
    return (
      <View style={styles.interactionCard}>
        <Text style={styles.interactionTitle}>Change agent mode?</Text>
        <Text style={styles.interactionPrompt}>{request.prompt}</Text>
        <View style={styles.actions}>
          <ActionButton
            label="Cancel"
            icon={X}
            secondary
            onPress={() =>
              onResponse?.({
                kind: "user-input",
                interactionId: request.interactionId,
                cancelled: true,
              })
            }
            styles={styles}
            theme={theme}
          />
          <ActionButton
            label={`Switch to ${mode}`}
            icon={Check}
            onPress={() =>
              onResponse?.({
                kind: "user-input",
                interactionId: request.interactionId,
                cancelled: false,
                responseData: { confirmed: true },
              })
            }
            styles={styles}
            theme={theme}
          />
        </View>
      </View>
    );
  }

  if (request.kind === "user-input") {
    const input = parseSimpleUserInput(request.inputKind, request.payload);
    if (input)
      return (
        <NativeSimpleInput
          key={request.interactionId}
          request={request}
          input={input}
          onResponse={onResponse}
          styles={styles}
          theme={theme}
        />
      );
    return (
      <View style={styles.interactionCard}>
        <Text style={styles.interactionTitle}>Unsupported interaction</Text>
        <Text style={styles.interactionPrompt}>{request.prompt}</Text>
        <ActionButton
          label="Cancel request"
          icon={X}
          secondary
          onPress={() =>
            onResponse?.({
              kind: "user-input",
              interactionId: request.interactionId,
              cancelled: true,
            })
          }
          styles={styles}
          theme={theme}
        />
      </View>
    );
  }
  if (request.kind === "workflow-gate") {
    return (
      <View style={styles.interactionCard}>
        <Text style={styles.interactionTitle}>{request.source.nodeName || "Human Gate"}</Text>
        <Text style={styles.interactionPrompt}>{request.prompt}</Text>
        {request.inputPreview ? (
          <Text style={styles.interactionPrompt}>{request.inputPreview}</Text>
        ) : null}
        {request.allowResponseText ? (
          <TextInput
            accessibilityLabel="Response"
            value={responseText}
            onChangeText={setResponseText}
            multiline
            placeholder="Response"
            style={styles.responseInput}
          />
        ) : null}
        <View style={styles.actions}>
          <ActionButton
            label="Stop workflow"
            icon={X}
            secondary
            onPress={() => onResponse?.(buildWorkflowGateResponse(request))}
            styles={styles}
            theme={theme}
          />
          {request.choices.map((choice, index) => (
            <ActionButton
              key={choice.choiceId}
              label={choice.label}
              icon={Check}
              secondary={index > 0}
              onPress={() =>
                onResponse?.(buildWorkflowGateResponse(request, choice.choiceId, responseText))
              }
              styles={styles}
              theme={theme}
            />
          ))}
        </View>
      </View>
    );
  }
  const respond = (approved: boolean, scope: ApprovalScope = "Once") =>
    onResponse?.({ kind: request.kind, interactionId: request.interactionId, approved, scope });
  if (permissionMode === "fullAccess") return null;
  return (
    <View style={styles.interactionCard}>
      <View style={styles.specialHeader}>
        <ShieldCheck color={theme.primary} size={18} />
        <Text style={styles.interactionTitle}>
          {request.source.toolName || request.source.nodeName || "Human interaction"}
        </Text>
      </View>
      <Text style={styles.interactionPrompt}>{request.prompt}</Text>
      {request.arguments != null ? (
        <NativeMarkdown
          value={`\`\`\`json\n${JSON.stringify(request.arguments, null, 2)}\n\`\`\``}
          theme={theme}
        />
      ) : null}
      <View style={styles.actions}>
        <ActionButton
          label="Reject"
          icon={X}
          secondary
          onPress={() => respond(false)}
          styles={styles}
          theme={theme}
        />
        {permissionMode !== "alwaysAsk" ? (
          <ActionButton
            label="Allow same arguments"
            icon={Check}
            secondary
            onPress={() => respond(true, "AlwaysArguments")}
            styles={styles}
            theme={theme}
          />
        ) : null}
        <ActionButton
          label="Allow once"
          icon={Check}
          onPress={() => respond(true)}
          styles={styles}
          theme={theme}
        />
      </View>
    </View>
  );
}

function NativeSimpleInput({
  request,
  input,
  onResponse,
  styles,
  theme,
}: {
  request: PendingInteraction;
  input: SimpleUserInput;
  onResponse?: (response: NativeHumanResponse) => void;
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  const [value, setValue] = React.useState(input.prefill ?? "");
  return (
    <View style={styles.interactionCard}>
      <Text style={styles.interactionPrompt}>{request.prompt}</Text>
      {input.message && input.message !== request.prompt ? (
        <Text style={styles.interactionPrompt}>{input.message}</Text>
      ) : null}
      {input.inputKind === "select" ? (
        input.options.map((option) => (
          <Pressable
            key={option}
            onPress={() => setValue(option)}
            style={[styles.option, value === option && styles.optionSelected]}
          >
            <View style={[styles.optionDot, value === option && styles.optionDotSelected]} />
            <Text style={styles.optionTitle}>{option}</Text>
          </Pressable>
        ))
      ) : input.inputKind !== "confirm" ? (
        <TextInput
          value={value}
          onChangeText={setValue}
          multiline={input.inputKind === "editor"}
          placeholder={input.placeholder ?? "Response"}
          style={styles.responseInput}
        />
      ) : null}
      <View style={styles.actions}>
        <ActionButton
          label="Cancel"
          icon={X}
          secondary
          onPress={() =>
            onResponse?.({
              kind: "user-input",
              interactionId: request.interactionId,
              cancelled: true,
            })
          }
          styles={styles}
          theme={theme}
        />
        <ActionButton
          label={input.inputKind === "confirm" ? "Confirm" : "Submit"}
          icon={Check}
          disabled={input.inputKind === "select" && !input.options.includes(value)}
          onPress={() =>
            onResponse?.({
              kind: "user-input",
              interactionId: request.interactionId,
              cancelled: false,
              responseData: input.inputKind === "confirm" ? { confirmed: true } : { value },
            })
          }
          styles={styles}
          theme={theme}
        />
      </View>
    </View>
  );
}

function NativeQuestions({
  request,
  useQuestionIds = false,
  disabled = false,
  onSubmit,
  onCancel,
  styles,
  theme,
}: {
  request: { prompt: string; questions: HumanInteractionQuestion[] };
  useQuestionIds?: boolean;
  disabled?: boolean;
  onSubmit: (response: HumanInteractionQuestionResponse) => void;
  onCancel: () => void;
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  const { questions } = request;
  const [index, setIndex] = React.useState(0);
  const [selections, setSelections] = React.useState<HumanInteractionQuestionSelections>(() =>
    createQuestionSelections(questions),
  );
  const question = questions[index]!;
  const questionKey = getHumanInteractionQuestionKey(question);
  const selection = selections[questionKey]!;
  const response = buildQuestionResponse(questions, selections, { useQuestionIds });
  const select = (label: string) => {
    setSelections((current) => {
      const selected = current[questionKey]!;
      const next = question.multiSelect
        ? selected.selected.includes(label)
          ? selected.selected.filter((item) => item !== label)
          : [...selected.selected, label]
        : [label];
      return {
        ...current,
        [questionKey]: { ...selected, selected: next, otherSelected: false },
      };
    });
  };
  return (
    <View style={styles.interactionCard}>
      <Text style={styles.interactionTitle}>Your input is needed</Text>
      <Text style={styles.interactionPrompt}>{request.prompt}</Text>
      <Text style={styles.questionHeader}>{question.header}</Text>
      <Text style={styles.questionText}>{question.question}</Text>
      {question.options.length === 0 ? (
        <TextInput
          accessibilityLabel={question.question}
          secureTextEntry={question.secret}
          value={selection.otherText}
          onChangeText={(value) =>
            setSelections((current) => ({
              ...current,
              [questionKey]: { ...selection, otherText: value },
            }))
          }
          editable={!disabled}
          placeholder="Your answer"
          style={styles.responseInput}
        />
      ) : (
        question.options.map((option, optionIndex) => {
          const selected = selection.selected.includes(option.label);
          return (
            <Pressable
              key={`${option.label}-${optionIndex}`}
              disabled={disabled}
              onPress={() => select(option.label)}
              style={[
                styles.option,
                selected && styles.optionSelected,
                disabled && styles.disabled,
              ]}
            >
              <View style={[styles.optionDot, selected && styles.optionDotSelected]} />
              <View style={styles.specialCopy}>
                <Text style={styles.optionTitle}>{option.label}</Text>
                <Text style={styles.optionDescription}>{option.description}</Text>
              </View>
            </Pressable>
          );
        })
      )}
      {question.options.length > 0 && question.allowOther ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: selection.otherSelected }}
            disabled={disabled}
            onPress={() =>
              setSelections((current) => ({
                ...current,
                [questionKey]: { ...selection, selected: [], otherSelected: true },
              }))
            }
            style={[
              styles.option,
              selection.otherSelected && styles.optionSelected,
              disabled && styles.disabled,
            ]}
          >
            <View style={[styles.optionDot, selection.otherSelected && styles.optionDotSelected]} />
            <Text style={styles.optionTitle}>Other</Text>
          </Pressable>
          {selection.otherSelected ? (
            <TextInput
              accessibilityLabel={`${question.question} other answer`}
              secureTextEntry={question.secret}
              value={selection.otherText}
              onChangeText={(value) =>
                setSelections((current) => ({
                  ...current,
                  [questionKey]: { ...selection, otherText: value },
                }))
              }
              editable={!disabled}
              placeholder="Type your answer…"
              style={styles.responseInput}
            />
          ) : null}
        </>
      ) : null}
      <View style={styles.questionNavigation}>
        <Text style={styles.questionCount}>
          {index + 1} / {questions.length}
        </Text>
        {index > 0 ? (
          <ActionButton
            label="Previous"
            icon={ChevronRight}
            secondary
            disabled={disabled}
            onPress={() => setIndex((current) => current - 1)}
            styles={styles}
            theme={theme}
          />
        ) : null}
        {index < questions.length - 1 ? (
          <ActionButton
            label="Next"
            icon={ChevronRight}
            secondary
            disabled={disabled}
            onPress={() => setIndex((current) => current + 1)}
            styles={styles}
            theme={theme}
          />
        ) : null}
      </View>
      <View style={styles.actions}>
        <ActionButton
          label="Cancel"
          icon={X}
          secondary
          disabled={disabled}
          onPress={onCancel}
          styles={styles}
          theme={theme}
        />
        <ActionButton
          label="Submit answers"
          icon={Check}
          disabled={!response || disabled}
          onPress={() => response && onSubmit(response)}
          styles={styles}
          theme={theme}
        />
      </View>
    </View>
  );
}

function ActionButton({
  label,
  icon: Icon,
  secondary = false,
  disabled = false,
  onPress,
  styles,
  theme,
}: {
  label: string;
  icon: typeof Check;
  secondary?: boolean;
  disabled?: boolean;
  onPress(): void;
  styles: ReturnType<typeof createStyles>;
  theme: NativeChatTheme;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.actionButton,
        secondary && styles.actionButtonSecondary,
        disabled && styles.disabled,
      ]}
    >
      <Icon color={secondary ? theme.ink : theme.white} size={15} />
      <Text style={[styles.actionButtonText, secondary && styles.actionButtonTextSecondary]}>
        {label}
      </Text>
    </Pressable>
  );
}

function createStyles(theme: NativeChatTheme) {
  return StyleSheet.create({
    center: { flex: 1, alignItems: "center", justifyContent: "center" },
    empty: { flex: 1, paddingHorizontal: 42, alignItems: "center", justifyContent: "center" },
    emptyTitle: { color: theme.ink, fontFamily: theme.fontSemibold, fontSize: 20 },
    emptyText: {
      color: theme.muted,
      fontFamily: theme.fontRegular,
      fontSize: 14,
      lineHeight: 21,
      textAlign: "center",
      marginTop: 8,
    },
    list: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16, gap: 12 },
    datePill: {
      alignSelf: "center",
      paddingHorizontal: 12,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: theme.code,
      marginBottom: 4,
    },
    dateText: { color: theme.muted, fontFamily: theme.fontMedium, fontSize: 11 },
    messageBlock: { width: "100%", gap: 4 },
    messageRow: { width: "100%", flexDirection: "row" },
    messageRowAgent: { justifyContent: "flex-start" },
    messageRowUser: { justifyContent: "flex-end" },
    messageRowFull: { justifyContent: "flex-start" },
    workSummary: {
      marginTop: 16,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.border,
      paddingBottom: 4,
    },
    workSummaryButton: {
      minHeight: 44,
      minWidth: 44,
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "flex-start",
      gap: 6,
    },
    workSummaryName: {
      flexShrink: 1,
      color: theme.ink,
      fontFamily: theme.fontMedium,
      fontSize: 14,
    },
    workSummaryText: { color: theme.muted, fontFamily: theme.fontRegular, fontSize: 14 },
    workSummaryResult: { width: "100%" },
    resultSection: {
      width: "100%",
      marginTop: 20,
      paddingTop: 16,
      borderTopWidth: 1,
      borderTopColor: theme.border,
      borderStyle: "dashed",
    },
    author: { color: theme.muted, fontFamily: theme.fontMedium, fontSize: 11, marginLeft: 4 },
    authorUser: { marginLeft: 0, marginRight: 4, textAlign: "right" },
    bubble: {
      paddingHorizontal: 13,
      paddingVertical: 10,
      borderRadius: 14,
      overflow: "hidden",
      maxWidth: "88%",
      flexShrink: 1,
    },
    fullBubble: { width: "100%", maxWidth: "100%" },
    compactBubble: { paddingHorizontal: 0, paddingVertical: 0 },
    userBubble: { backgroundColor: "#f3f3f4", paddingVertical: 5 },
    agentBubble: { backgroundColor: "transparent", paddingHorizontal: 0, paddingVertical: 0 },
    resultBubble: {
      width: "100%",
      backgroundColor: theme.white,
      borderWidth: 1,
      borderColor: theme.border,
    },
    resultHeading: {
      alignSelf: "flex-start",
      marginBottom: 16,
      paddingBottom: 4,
      paddingRight: 16,
      borderBottomWidth: 1,
      borderBottomColor: theme.border,
      borderStyle: "dashed",
    },
    resultTitle: {
      color: theme.ink,
      fontFamily: theme.fontSemibold,
      fontSize: 16,
    },
    plainText: { color: theme.ink, fontFamily: theme.fontRegular, fontSize: 14, lineHeight: 21 },
    contentError: {
      color: theme.danger,
      fontFamily: theme.fontMedium,
      fontSize: 13,
      lineHeight: 19,
    },
    messageImage: {
      width: 220,
      height: 160,
      borderRadius: 10,
      backgroundColor: theme.surface,
      marginBottom: 6,
    },
    linkRow: { flexDirection: "row", alignItems: "center", gap: 7 },
    linkText: { flex: 1, color: theme.primary, fontFamily: theme.fontMedium, fontSize: 13 },
    reasoningHeader: { flexDirection: "row", alignItems: "flex-start", gap: 5 },
    collapsibleContent: { flexShrink: 1, minWidth: 0 },
    planCard: {
      width: "100%",
      padding: 14,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: theme.border,
      backgroundColor: theme.surface,
    },
    planTitle: {
      color: theme.muted,
      fontFamily: theme.fontSemibold,
      fontSize: 13,
      marginBottom: 8,
    },
    toolCard: {
      width: "100%",
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 8,
      backgroundColor: theme.white,
      overflow: "hidden",
    },
    toolHeader: {
      minHeight: 48,
      paddingHorizontal: 12,
      paddingVertical: 12,
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
    },
    toolTitle: { flex: 1, color: theme.ink, fontFamily: theme.fontSemibold, fontSize: 15 },
    toolBody: { padding: 12, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.border },
    specialCard: {
      width: "100%",
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 14,
      backgroundColor: theme.surface,
      padding: 13,
    },
    specialHeader: { flexDirection: "row", alignItems: "center", gap: 9 },
    specialCopy: { flex: 1, minWidth: 0 },
    specialTitle: { color: theme.ink, fontFamily: theme.fontSemibold, fontSize: 14 },
    specialDescription: {
      color: theme.muted,
      fontFamily: theme.fontRegular,
      fontSize: 12,
      marginTop: 2,
    },
    completedText: { textDecorationLine: "line-through", opacity: 0.65 },
    warningCard: { borderColor: theme.warning, backgroundColor: theme.warningSoft },
    warningText: {
      color: theme.warning,
      fontFamily: theme.fontRegular,
      fontSize: 13,
      lineHeight: 19,
    },
    smallButton: {
      minHeight: 34,
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 10,
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 9,
      backgroundColor: theme.white,
    },
    smallButtonText: { color: theme.ink, fontFamily: theme.fontMedium, fontSize: 12 },
    questionResult: { width: "100%" },
    questionResultHeader: {
      flexDirection: "row",
      alignItems: "center",
      gap: 7,
      paddingVertical: 5,
    },
    questionResultTitle: { color: theme.muted, fontFamily: theme.fontMedium, fontSize: 13 },
    answerRow: { paddingLeft: 28, paddingVertical: 8 },
    answerQuestion: { color: theme.ink, fontFamily: theme.fontMedium, fontSize: 14 },
    answerText: { color: theme.muted, fontFamily: theme.fontRegular, fontSize: 14, marginTop: 3 },
    interactionCard: {
      width: "100%",
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 14,
      backgroundColor: theme.white,
      padding: 14,
      gap: 10,
    },
    interactionTitle: { color: theme.ink, fontFamily: theme.fontSemibold, fontSize: 15 },
    interactionPrompt: {
      color: theme.muted,
      fontFamily: theme.fontRegular,
      fontSize: 13,
      lineHeight: 19,
    },
    responseInput: {
      minHeight: 54,
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 9,
      backgroundColor: theme.white,
      color: theme.ink,
      padding: 10,
      fontFamily: theme.fontRegular,
      fontSize: 14,
    },
    actions: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "flex-end",
      gap: 8,
      marginTop: 2,
    },
    actionButton: {
      minHeight: 36,
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 11,
      borderRadius: 9,
      backgroundColor: theme.primary,
    },
    actionButtonSecondary: {
      backgroundColor: theme.white,
      borderWidth: 1,
      borderColor: theme.border,
    },
    actionButtonText: { color: theme.white, fontFamily: theme.fontSemibold, fontSize: 12 },
    actionButtonTextSecondary: { color: theme.ink },
    disabled: { opacity: 0.45 },
    questionHeader: {
      alignSelf: "flex-start",
      color: theme.primary,
      fontFamily: theme.fontMedium,
      fontSize: 11,
      backgroundColor: theme.code,
      borderRadius: 6,
      paddingHorizontal: 7,
      paddingVertical: 3,
    },
    questionText: {
      color: theme.ink,
      fontFamily: theme.fontSemibold,
      fontSize: 14,
      lineHeight: 20,
    },
    option: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 10,
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 10,
      padding: 11,
    },
    optionSelected: { borderColor: theme.primary, backgroundColor: theme.surface },
    optionDot: {
      width: 16,
      height: 16,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.border,
      marginTop: 2,
    },
    optionDotSelected: { borderWidth: 5, borderColor: theme.primary },
    optionTitle: { color: theme.ink, fontFamily: theme.fontMedium, fontSize: 13 },
    optionDescription: {
      color: theme.muted,
      fontFamily: theme.fontRegular,
      fontSize: 12,
      lineHeight: 17,
      marginTop: 2,
    },
    questionNavigation: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: 8,
    },
    questionCount: {
      color: theme.muted,
      fontFamily: theme.fontMedium,
      fontSize: 11,
      marginRight: "auto",
    },
    status: {
      paddingHorizontal: 16,
      paddingVertical: 5,
      color: theme.warning,
      backgroundColor: theme.warningSoft,
      fontFamily: theme.fontMedium,
      fontSize: 11,
    },
    error: {
      paddingHorizontal: 16,
      paddingVertical: 6,
      color: theme.danger,
      backgroundColor: theme.dangerSoft,
      fontFamily: theme.fontRegular,
      fontSize: 11,
    },
  });
}
