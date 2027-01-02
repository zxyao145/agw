import { router } from "expo-router";
import { createUuidV7 } from "@agw/api";
import { ChevronLeft, MoreHorizontal, Trash2 } from "lucide-react-native";
import React from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { IconButton } from "@/components/icon-button";
import { ScreenFrame } from "@/components/screen-frame";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { getErrorMessage } from "@/lib/errors";
import { colors, layout, radius, typography } from "@/theme/tokens";

import { toPreviewLines, type PreviewLine } from "./preview-lines";

export function FilePreviewScreen({
  path,
  diff,
  directoryId,
  projectId: requestedProjectId,
  initialLine,
}: {
  path: string;
  diff: boolean;
  directoryId?: string;
  projectId?: string;
  initialLine?: number;
}): React.JSX.Element {
  "use no memo";
  const insets = useSafeAreaInsets();
  const workspace = useWorkspace();
  const projectId = requestedProjectId ?? workspace.selectedProjectId;
  const directoryPath = workspace.projects
    .find((project) => project.id === projectId)
    ?.additionalDirectories?.find((directory) => directory.id === directoryId)?.path;
  const [lines, setLines] = React.useState<PreviewLine[]>([]);
  const [source] = React.useState(workspace.conversation);
  const conversation =
    source === workspace.conversation && source?.key.projectId === projectId ? source : undefined;
  const comments =
    conversation?.draft.comments.filter(
      (comment) =>
        comment.filePath === path && (comment.directoryId ?? null) === (directoryId || null),
    ) ?? [];
  const [selectedLine, setSelectedLine] = React.useState<PreviewLine | null>(null);
  const list = React.useRef<FlatList<PreviewLine>>(null);
  const [editing, setEditing] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const loadGenerationRef = React.useRef(0);

  const load = React.useCallback(async () => {
    if (!workspace.filesService || !projectId || !path) return;
    const generation = ++loadGenerationRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = diff
        ? await workspace.filesService.getFileDiff(projectId, path, undefined, directoryId || null)
        : null;
      if (result?.isBinary) throw new Error("Binary file. Line comments are unavailable.");
      const content = result
        ? result.diff
        : await workspace.filesService.readFile(projectId, path, directoryId || null);
      if (generation !== loadGenerationRef.current) return;
      setLines(toPreviewLines(content, diff));
    } catch (caught) {
      if (generation === loadGenerationRef.current) setError(getErrorMessage(caught));
    } finally {
      if (generation === loadGenerationRef.current) setLoading(false);
    }
  }, [diff, path, directoryId, workspace.filesService, projectId]);
  React.useEffect(() => {
    setEditing(null);
    setSelectedLine(null);
    void load();
    return () => {
      loadGenerationRef.current += 1;
    };
  }, [load]);
  React.useEffect(() => {
    if (!initialLine || !lines[initialLine - 1] || loading) return;
    const frame = requestAnimationFrame(() =>
      list.current?.scrollToIndex({ index: initialLine - 1, animated: false, viewPosition: 0.3 }),
    );
    return () => cancelAnimationFrame(frame);
  }, [initialLine, lines, loading]);

  const deleteFile = () =>
    Alert.alert(`Delete ${fileName(path)}?`, "This cannot be undone.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () =>
          void workspace
            .filesService!.deleteFile(projectId!, path, directoryId || null)
            .then(() => router.back())
            .catch((caught) => setError(getErrorMessage(caught))),
      },
    ]);
  const resetFile = () =>
    Alert.alert(
      `Reset ${fileName(path)}?`,
      "All uncommitted changes in this file will be discarded.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Reset",
          style: "destructive",
          onPress: () =>
            void workspace
              .filesService!.resetFile(projectId!, path, directoryId || null)
              .then(load)
              .catch((caught) => setError(getErrorMessage(caught))),
        },
      ],
    );
  const showActions = () =>
    Alert.alert(fileName(path), undefined, [
      ...(diff ? [{ text: "Reset to HEAD", onPress: resetFile }] : []),
      { text: "Delete", style: "destructive", onPress: deleteFile },
      { text: "Cancel", style: "cancel" },
    ]);

  return (
    <ScreenFrame>
      <View
        style={[
          styles.header,
          { paddingTop: insets.top, height: layout.headerHeight + insets.top },
        ]}
      >
        <IconButton
          icon={ChevronLeft}
          label="Back to files"
          color={colors.primary}
          onPress={() => router.back()}
        />
        <View style={styles.headerCopy}>
          <Text numberOfLines={1} style={styles.title}>
            {fileName(path)}
          </Text>
          <Text numberOfLines={1} style={styles.path}>
            {directoryPath ? `${directoryPath} / ${path}` : path}
          </Text>
        </View>
        <IconButton icon={MoreHorizontal} label="File actions" onPress={showActions} />
      </View>
      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.primary} />
        </View>
      ) : error ? (
        <View style={styles.center}>
          <Text style={styles.error}>{error}</Text>
        </View>
      ) : (
        <FlatList
          ref={list}
          onScrollToIndexFailed={({ averageItemLength, index }) =>
            list.current?.scrollToOffset({ offset: averageItemLength * index, animated: false })
          }
          ListEmptyComponent={<Text style={styles.path}>No text changes</Text>}
          data={lines}
          keyExtractor={(item) => item.key}
          contentContainerStyle={[styles.lines, { paddingBottom: insets.bottom + 24 }]}
          horizontal={false}
          renderItem={({ item }) => (
            <View>
              <Pressable
                onPress={() => {
                  if (!conversation || item.kind === "meta") return;
                  setEditing(null);
                  setSelectedLine(item);
                }}
                style={[
                  styles.line,
                  item.line === initialLine && styles.highlight,
                  item.kind === "added" && styles.added,
                  item.kind === "deleted" && styles.deleted,
                  item.kind === "meta" && styles.meta,
                ]}
              >
                <Text style={styles.lineNumber}>{item.kind === "meta" ? "" : item.line}</Text>
                <Text selectable style={[styles.lineText, item.kind === "meta" && styles.metaText]}>
                  {item.text || " "}
                </Text>
              </Pressable>
              {comments
                .filter((comment) => comment.lineNumber === item.line && comment.side === item.side)
                .map((comment) => (
                  <View key={comment.id} style={styles.comment}>
                    <Text
                      accessibilityRole="button"
                      onPress={() => {
                        setEditing(comment.id);
                        setSelectedLine(item);
                      }}
                      style={styles.commentText}
                    >
                      {comment.content}
                    </Text>
                    <IconButton
                      icon={Trash2}
                      label="Delete line comment"
                      color={colors.danger}
                      size={15}
                      onPress={() => {
                        if (!conversation) return;
                        conversation.draft.comments = conversation.draft.comments.filter(
                          (c) => c.id !== comment.id,
                        );
                        conversation.change();
                      }}
                    />
                  </View>
                ))}
            </View>
          )}
        />
      )}
      <CommentDialog
        line={selectedLine?.line ?? null}
        initial={comments.find((c) => c.id === editing)?.content ?? ""}
        onClose={() => setSelectedLine(null)}
        onSave={(text) => {
          if (!conversation || !selectedLine) return;
          conversation.draft.comments = [
            ...conversation.draft.comments.filter((c) => c.id !== editing),
            {
              id: editing ?? createUuidV7(),
              lineNumber: selectedLine.line,
              side: selectedLine.side,
              content: text,
              projectId: projectId!,
              directoryId: directoryId || null,
              directoryName: directoryPath,
              filePath: path,
            },
          ];
          conversation.change();
          setSelectedLine(null);
        }}
      />
    </ScreenFrame>
  );
}

function CommentDialog({
  line,
  initial,
  onClose,
  onSave,
}: {
  line: number | null;
  initial: string;
  onClose(): void;
  onSave(text: string): void;
}): React.JSX.Element {
  const [text, setText] = React.useState("");
  React.useEffect(() => setText(initial), [line, initial]);
  return (
    <Modal transparent animationType="fade" visible={line !== null} onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.dialog}>
          <Text style={styles.dialogTitle}>Comment on line {line}</Text>
          <TextInput
            autoFocus
            multiline
            value={text}
            onChangeText={setText}
            placeholder="Write a comment…"
            placeholderTextColor={colors.subtle}
            style={styles.commentInput}
          />
          <View style={styles.dialogActions}>
            <Pressable onPress={onClose} style={styles.cancelButton}>
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
            <Pressable
              disabled={!text.trim()}
              onPress={() => onSave(text.trim())}
              style={[styles.saveButton, !text.trim() && styles.disabled]}
            >
              <Text style={styles.saveText}>Save</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function fileName(path: string): string {
  return path.split("/").at(-1) || path || "File";
}

const styles = StyleSheet.create({
  header: {
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  headerCopy: { flex: 1, alignItems: "center", minWidth: 0 },
  title: { color: colors.ink, fontFamily: typography.semibold, fontSize: 15 },
  path: {
    maxWidth: "92%",
    color: colors.muted,
    fontFamily: typography.regular,
    fontSize: 10,
    marginTop: 2,
  },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  error: {
    color: colors.danger,
    fontFamily: typography.regular,
    fontSize: 13,
    textAlign: "center",
  },
  lines: { paddingVertical: 10, backgroundColor: colors.white },
  line: { minHeight: 24, flexDirection: "row", paddingRight: 10 },
  lineNumber: {
    width: 45,
    paddingRight: 9,
    color: colors.subtle,
    fontFamily: "Menlo",
    fontSize: 10,
    lineHeight: 20,
    textAlign: "right",
    backgroundColor: colors.surface,
  },
  lineText: {
    flex: 1,
    paddingLeft: 9,
    color: colors.ink,
    fontFamily: "Menlo",
    fontSize: 11,
    lineHeight: 20,
  },
  added: { backgroundColor: colors.successSoft },
  highlight: { backgroundColor: colors.warningSoft },
  deleted: { backgroundColor: colors.dangerSoft },
  meta: { backgroundColor: colors.primarySoft, paddingHorizontal: 10, marginTop: 4 },
  metaText: { color: colors.primary, fontFamily: "Menlo" },
  comment: {
    marginLeft: 45,
    paddingLeft: 10,
    minHeight: 46,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.warningSoft,
  },
  commentText: {
    flex: 1,
    color: colors.warning,
    fontFamily: typography.regular,
    fontSize: 12,
    lineHeight: 17,
  },
  backdrop: {
    flex: 1,
    padding: 24,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.overlay,
  },
  dialog: {
    width: "100%",
    padding: 20,
    borderRadius: radius.lg,
    backgroundColor: colors.background,
  },
  dialogTitle: { color: colors.ink, fontFamily: typography.semibold, fontSize: 17 },
  commentInput: {
    minHeight: 90,
    marginTop: 14,
    padding: 12,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.white,
    color: colors.ink,
    fontFamily: typography.regular,
    fontSize: 14,
    textAlignVertical: "top",
  },
  dialogActions: { marginTop: 14, flexDirection: "row", justifyContent: "flex-end", gap: 10 },
  cancelButton: { minHeight: 40, paddingHorizontal: 14, justifyContent: "center" },
  cancelText: { color: colors.primary, fontFamily: typography.semibold, fontSize: 13 },
  saveButton: {
    minHeight: 40,
    paddingHorizontal: 20,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.pill,
    backgroundColor: colors.primary,
  },
  saveText: { color: colors.white, fontFamily: typography.semibold, fontSize: 13 },
  disabled: { opacity: 0.4 },
});
