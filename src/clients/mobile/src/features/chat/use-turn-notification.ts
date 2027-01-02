import type { TaskNotice } from "@agw/chat-native/workspace";
import * as Notifications from "expo-notifications";
import React from "react";
import { AppState, Platform } from "react-native";

import { getTurnNotificationContent } from "./turn-notification";

export function useTurnNotification() {
  const [message, setMessage] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(null), 4000);
    return () => clearTimeout(timer);
  }, [message]);
  React.useEffect(() => {
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: false,
        shouldShowList: false,
        shouldPlaySound: false,
        shouldSetBadge: false,
      }),
    });
    // Android 13+ 要求先创建通道再进入权限流程；权限在应用首次打开时申请。
    void (async () => {
      try {
        if (Platform.OS === "android") {
          await Notifications.setNotificationChannelAsync("default", {
            name: "Default",
            importance: Notifications.AndroidImportance.HIGH,
          });
        }
        await Notifications.requestPermissionsAsync();
      } catch {
        // 通知不可用时不阻塞应用启动。
      }
    })();
  }, []);

  const onNotice = React.useCallback((notify: TaskNotice) => {
    if (AppState.currentState === "active") {
      setMessage(getTurnNotificationContent(notify).title);
      return;
    }
    void (async () => {
      try {
        const settings = await Notifications.getPermissionsAsync();
        const provisional =
          settings.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;
        if (!settings.granted && !provisional) return;
        await Notifications.scheduleNotificationAsync({
          content: getTurnNotificationContent(notify),
          trigger: null,
        });
      } catch {
        // 调度失败时静默放弃；通知是尽力而为的补充。
      }
    })();
  }, []);
  return { message, onNotice };
}
