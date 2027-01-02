import {
  NativeWorkspaceProvider,
  useNativeWorkspace,
  type NativeVerifiedServer,
} from "@agw/chat-native/workspace";
import React from "react";
import { Text, StyleSheet } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { colors, typography } from "@/theme/tokens";

import { useTurnNotification } from "@/features/chat/use-turn-notification";
import { useSession } from "@/features/servers/session-provider";

export function WorkspaceProvider({ children }: { children: React.ReactNode }) {
  const { verifiedServer } = useSession();
  const { message, onNotice } = useTurnNotification();
  const { top } = useSafeAreaInsets();
  return (
    <NativeWorkspaceProvider
      verifiedServer={verifiedServer as NativeVerifiedServer | null}
      onNotice={onNotice}
    >
      {children}
      {message && verifiedServer ? (
        <Text
          pointerEvents="none"
          accessibilityRole="alert"
          style={[styles.notice, { top: top + 4 }]}
        >
          {message}
        </Text>
      ) : null}
    </NativeWorkspaceProvider>
  );
}

const styles = StyleSheet.create({
  notice: {
    position: "absolute",
    alignSelf: "center",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: colors.ink,
    color: colors.white,
    fontFamily: typography.medium,
    fontSize: 13,
  },
});

export const useWorkspace = useNativeWorkspace;
export type { NativeWorkspaceContextValue as WorkspaceContextValue } from "@agw/chat-native/workspace";
