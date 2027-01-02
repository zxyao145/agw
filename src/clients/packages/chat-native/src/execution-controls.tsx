import React from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { getAgentflowTodoItems } from "@agw/chat-core";
import type { NativeConversation } from "./native-conversation";
import { useNativeChat, useNativeComposer } from "./native-chat-provider";
import { defaultNativeChatTheme as theme } from "./theme";

function Action({
  label,
  onPress,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [styles.action, (disabled || pressed) && styles.dim]}
    >
      <Text style={styles.label}>{label}</Text>
    </Pressable>
  );
}

export function ExecutionControls({
  conversation,
  replyMode,
  canSend,
}: {
  conversation: NativeConversation;
  replyMode: boolean;
  canSend: boolean;
}) {
  "use no memo";
  const { steerNodes = [], supportsSteer, permissionUnavailable } = useNativeChat();
  const composer = useNativeComposer();
  const [panel, setPanel] = React.useState<"queue" | "nodes" | "comments" | "progress" | null>(
    null,
  );
  const [edit, setEdit] = React.useState("");
  const { manager, key, queue, handle, draft } = conversation;
  const run = manager.getAgentflowNodeRun(key);
  const nodes = Object.values(run.agentExecutionById);
  const todos = run.agentflowId
    ? getAgentflowTodoItems(manager.getAgentflowTodoState(key))
    : manager.getStandaloneTodoItems(key);
  React.useEffect(() => () => handle?.setEditingQueuedItem(null), [handle]);
  const close = () => {
    handle?.setEditingQueuedItem(null);
    setPanel(null);
  };
  const count = queue.items.length + queue.steers.length;
  const canSteer = !replyMode && conversation.executing && (supportsSteer || steerNodes.length > 0);
  const progress = conversation.executing && (todos.length > 0 || nodes.length > 0);
  if (!count && !canSteer && !progress && !draft.comments.length && !panel) return null;
  return (
    <>
      <ScrollView horizontal style={styles.bar} keyboardShouldPersistTaps="handled">
        {progress ? (
          <Action
            label={
              todos.length
                ? "Todo " + todos.filter((t) => t.isComplete).length + "/" + todos.length
                : "Workflow progress"
            }
            onPress={() => setPanel("progress")}
          />
        ) : null}
        {count ? (
          <Action
            label={(queue.paused ? "Paused · " : "Queue ") + count}
            onPress={() => setPanel("queue")}
          />
        ) : null}
        {draft.comments.length ? (
          <Action
            label={draft.comments.length + " comments"}
            onPress={() => setPanel("comments")}
          />
        ) : null}
        {canSteer ? (
          <Action
            label={steerNodes.length ? "Steer node…" : "Steer"}
            disabled={!canSend || !!permissionUnavailable}
            onPress={() =>
              steerNodes.length ? setPanel("nodes") : void composer.submit(undefined, "steer")
            }
          />
        ) : null}
      </ScrollView>
      <Modal transparent animationType="slide" visible={!!panel} onRequestClose={close}>
        <Pressable onPress={close} style={styles.backdrop} />
        <View style={styles.sheet}>
          <View style={styles.row}>
            <Text style={styles.title}>
              {panel === "nodes"
                ? "Choose a running node"
                : panel === "comments"
                  ? "File comments"
                  : panel === "progress"
                    ? "Progress"
                    : "Message queue"}
            </Text>
            <Action label="Done" onPress={close} />
          </View>
          <ScrollView keyboardShouldPersistTaps="handled">
            {panel === "progress" ? (
              <>
                {nodes.map((n) => (
                  <Text style={styles.item} key={n.executionId}>
                    {n.nodeName} · {n.status}
                  </Text>
                ))}
                {todos.map((t) => (
                  <Text style={styles.item} key={t.id}>
                    {t.isComplete ? "Done" : "Todo"} · {t.title}
                  </Text>
                ))}
              </>
            ) : null}
            {panel === "comments"
              ? draft.comments.map((comment) => (
                  <View key={comment.id} style={styles.entry}>
                    <Text style={styles.label}>
                      {comment.filePath}:{comment.lineNumber} · {comment.side}
                    </Text>
                    <Text style={styles.item}>{comment.content}</Text>
                    <Action
                      label="Remove"
                      onPress={() => {
                        draft.comments = draft.comments.filter((c) => c.id !== comment.id);
                        conversation.change();
                      }}
                    />
                  </View>
                ))
              : null}
            {panel === "nodes"
              ? steerNodes.map((n) => (
                  <Action
                    key={n.executionId}
                    label={n.nodeName + " · " + n.nodePath}
                    disabled={!canSend}
                    onPress={() => {
                      close();
                      void composer.submit(undefined, "steer", n);
                    }}
                  />
                ))
              : null}
            {panel === "queue" ? (
              <>
                {queue.steers.map((s) => (
                  <Text key={s.id} style={styles.item}>
                    Steer · {s.status} · {s.submission.text}
                  </Text>
                ))}
                {queue.pauseReason ? <Text style={styles.item}>{queue.pauseReason}</Text> : null}
                {queue.items.map((item) => (
                  <View key={item.id} style={styles.entry}>
                    {queue.editingItemId === item.id ? (
                      <TextInput
                        multiline
                        accessibilityLabel="Queued message"
                        style={styles.item}
                        value={edit}
                        onChangeText={setEdit}
                      />
                    ) : (
                      <Text style={styles.item}>{item.text}</Text>
                    )}
                    {item.attachments.length || item.fileCommentCount ? (
                      <Text style={styles.label}>
                        {item.attachments.length} images · {item.fileCommentCount} comments
                      </Text>
                    ) : null}
                    {item.uncertain ? (
                      <Text style={styles.item}>
                        Delivery unknown. Check the conversation before resuming.
                      </Text>
                    ) : null}
                    <View style={styles.row}>
                      {queue.editingItemId === item.id ? (
                        <>
                          <Action
                            label="Save"
                            disabled={
                              !edit.trim() && !item.attachments.length && !item.fileCommentCount
                            }
                            onPress={() => handle?.updateQueuedItem(item.id, edit)}
                          />
                          <Action
                            label="Cancel"
                            onPress={() => handle?.setEditingQueuedItem(null)}
                          />
                        </>
                      ) : (
                        <Action
                          label="Edit"
                          disabled={item.uncertain || !!queue.editingItemId}
                          onPress={() => {
                            setEdit(item.text);
                            handle?.setEditingQueuedItem(item.id);
                          }}
                        />
                      )}
                      <Action label="Remove" onPress={() => handle?.removeQueuedItem(item.id)} />
                    </View>
                  </View>
                ))}
                {queue.paused ? (
                  <Action
                    label="Resume queue"
                    disabled={!!conversation.reconnect || !!queue.editingItemId}
                    onPress={() => handle?.resumeQueue()}
                  />
                ) : null}
              </>
            ) : null}
          </ScrollView>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  bar: { flexGrow: 0, maxHeight: 40 },
  dim: { opacity: 0.4 },
  action: { minHeight: 36, justifyContent: "center", paddingHorizontal: 10 },
  label: {
    fontFamily: theme.fontMedium,
    color: theme.ink,
    fontSize: 13,
    fontVariant: ["tabular-nums"],
  },
  row: { flexDirection: "row", alignItems: "center", gap: 6 },
  backdrop: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(0,0,0,0.28)" },
  sheet: {
    marginTop: "auto",
    maxHeight: "72%",
    backgroundColor: theme.surface,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    padding: 16,
    paddingBottom: 32,
  },
  entry: {
    paddingVertical: 8,
    borderBottomColor: theme.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontFamily: theme.fontSemibold, color: theme.ink, fontSize: 16, flex: 1 },
  item: { fontFamily: theme.fontRegular, color: theme.ink, paddingVertical: 8, fontSize: 14 },
});
