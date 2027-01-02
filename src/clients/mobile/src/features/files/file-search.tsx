import type { FileContentMatch, ProjectFilesService } from "@agw/projects-core";
import { router } from "expo-router";
import React from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { colors, typography } from "@/theme/tokens";
import { getErrorMessage } from "@/lib/errors";

type Props = { projectId: string; directoryId: string | null; service: ProjectFilesService };
type Match = { path: string; lineNumber?: number; preview?: string };

export function FileSearch({ children, ...props }: React.PropsWithChildren<Props>) {
  const [text, setText] = React.useState("");
  const [content, setContent] = React.useState(false);
  const keyword = text.trim();
  return (
    <>
      <View style={styles.row}>
        <TextInput
          style={styles.input}
          accessibilityLabel="Search project files"
          placeholder={content ? "Search file contents" : "Search file names"}
          autoCorrect={false}
          autoCapitalize="none"
          placeholderTextColor={colors.subtle}
          value={text}
          onChangeText={setText}
        />
        <Pressable
          accessibilityRole="button"
          onPress={() => setContent(!content)}
          style={styles.switch}
        >
          <Text style={styles.text}>{content ? "Contents" : "Names"}</Text>
        </Pressable>
        {text ? (
          <Pressable onPress={() => setText("")} style={styles.switch}>
            <Text style={styles.text}>Clear</Text>
          </Pressable>
        ) : null}
      </View>
      {keyword ? (
        <Results
          key={JSON.stringify([keyword, content])}
          {...props}
          keyword={keyword}
          content={content}
        />
      ) : (
        children
      )}
    </>
  );
}

function Results({
  projectId,
  directoryId,
  service,
  keyword,
  content,
}: Props & { keyword: string; content: boolean }) {
  const [matches, setMatches] = React.useState<Match[]>([]);
  const [after, setAfter] = React.useState<FileContentMatch>();
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string>();
  const request = React.useRef<AbortController | null>(null);
  const load = React.useCallback(
    async (cursor?: FileContentMatch) => {
      request.current?.abort();
      const next = new AbortController();
      request.current = next;
      const { signal } = next;
      setLoading(true);
      setError(undefined);
      try {
        if (content) {
          const page = await service.searchFileContents(
            projectId,
            directoryId,
            keyword,
            cursor,
            signal,
          );
          if (signal.aborted) return;
          setMatches((current) => (cursor ? [...current, ...page.matches] : page.matches));
          setAfter(page.hasMore ? page.matches.at(-1) : undefined);
        } else {
          const page = await service.searchFiles(projectId, "", keyword, true, directoryId, signal);
          if (!signal.aborted)
            setMatches(
              page.results
                .filter((item) => item.type === "file")
                .map((item) => ({ path: item.relativePath })),
            );
        }
      } catch (caught) {
        if (!signal.aborted) setError(getErrorMessage(caught));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [projectId, directoryId, service, keyword, content],
  );
  React.useEffect(() => {
    const timer = setTimeout(() => void load(), 250);
    return () => {
      clearTimeout(timer);
      request.current?.abort();
    };
  }, [load]);
  return (
    <FlatList
      style={styles.list}
      keyboardShouldPersistTaps="handled"
      data={matches}
      keyExtractor={(item) => JSON.stringify([item.path, item.lineNumber])}
      ListEmptyComponent={
        !loading && !error ? <Text style={styles.text}>No matching files</Text> : null
      }
      ListFooterComponent={
        loading ? (
          <ActivityIndicator />
        ) : after || error ? (
          <Pressable onPress={() => void load(after)} style={styles.entry}>
            <Text style={styles.text}>{error ? error + " · Retry" : "Load more matches"}</Text>
          </Pressable>
        ) : null
      }
      renderItem={({ item }) => (
        <Pressable
          style={styles.entry}
          onPress={() =>
            router.push({
              pathname: "/file-preview",
              params: {
                projectId,
                directoryId: directoryId ?? "",
                path: item.path,
                line: item.lineNumber?.toString() ?? "",
              },
            })
          }
        >
          <Text style={styles.text} numberOfLines={1} ellipsizeMode="middle">
            {item.path}
            {item.lineNumber ? ":" + item.lineNumber : ""}
          </Text>
          {item.preview ? (
            <Text style={styles.preview} numberOfLines={2}>
              {item.preview}
            </Text>
          ) : null}
        </Pressable>
      )}
    />
  );
}

const styles = StyleSheet.create({
  list: { flex: 1, paddingHorizontal: 14 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  input: {
    flex: 1,
    height: 38,
    paddingHorizontal: 10,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 8,
    color: colors.ink,
    fontFamily: typography.regular,
    fontSize: 14,
  },
  switch: { padding: 6 },
  text: {
    fontSize: 13,
    fontFamily: typography.medium,
    color: colors.ink,
    fontVariant: ["tabular-nums"],
  },
  preview: { fontSize: 12, marginTop: 4, color: colors.muted },
  entry: {
    paddingVertical: 12,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});
