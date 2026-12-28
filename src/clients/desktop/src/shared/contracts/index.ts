export type {
  AgwDesktopBridge,
  AgwFloatingChatHostBridge,
  TurnNotificationRequest,
  TurnNotificationStatus,
  UninstallRequest,
  UninstallResult,
} from "./bridge";
export type {
  CreateExtensionFrameRequest,
  ExtensionFrameMount,
  ExtensionActivation,
  ExtensionCaller,
  ExtensionDialogFilter,
  ExtensionEvent,
  ExtensionFileSystemRequest,
  ExtensionFileSystemResult,
  ExtensionFrameBounds,
  ExtensionFrameLayoutUpdate,
  ExtensionFrameObscureRequest,
  ExtensionFrameSnapshot,
  OpenExtensionWorkspaceMenu,
  ExtensionGrants,
  ExtensionHttpRequest,
  ExtensionHttpResult,
  ExtensionInstallPreview,
  ExtensionInstallSource,
  ExtensionIpcError,
  ExtensionIpcResult,
  ExtensionOpenDialogOptions,
  ExtensionPortMessage,
  ExtensionRecoveryNotice,
  ExtensionRequestBlockedReason,
  ExtensionSafeModeState,
  ExtensionSaveDialogOptions,
  ExtensionSettings,
  ExtensionSource,
  ServerExtensionArchive,
  ServerExtensionCatalog,
  ServerExtensionCatalogRelease,
  ServerExtensionOrigin,
  ExtensionTheme,
  ExtensionValidation,
  ExtensionValidationError,
  ExtensionWatchRequest,
  InstalledExtension,
  SaveExtensionSdkTypesResult,
  UninstallExtensionOptions,
} from "./extension";
export type {
  AgwConfirmationBridge,
  ConfirmationAnswer,
  ConfirmationOrigin,
  ConfirmationView,
  HostConfirmationRequest,
  MessageBoxContent,
  PermissionApprovalView,
  UnsavedFileItem,
} from "./confirmation";
export type {
  AgwFloatingChatButtonBridge,
  FloatingChatButtonDrag,
  FloatingChatButtonRequest,
  FloatingChatButtonViewState,
} from "./floating-chat";
export type { DesktopRuntimeState, LocalServerRuntime } from "./runtime";
export type { ImageContextMenuRequest } from "./image";
export type { DesktopNotification, DesktopNotificationFrame } from "./notification";
export type { DesktopPlatform, ServerProfile } from "./server-profile";
export type { LocalSkill, LocalSkillPackage, LocalSkillScan } from "./local-skills";
export type {
  AppearanceMode,
  AppearanceSettings,
  CloseBehavior,
  DesktopSettings,
  DesktopSettingsUpdate,
  FontSizeSettings,
  PackageFlavor,
} from "./settings";
export type {
  DecodedText,
  EncodedText,
  EncodeTextOptions,
  TextEncodingInfo,
  TextEol,
} from "./text";
export type {
  DesktopUpdateCheckResult,
  DesktopUpdateProgress,
  DesktopUpdateStatus,
} from "./update";
export type {
  JsonValue,
  PersistedChatTab,
  PersistedExtensionTab,
  PersistedFileTab,
  PersistedFloatingChat,
  PersistedTab,
  PersistedTabGroup,
  WorkspaceCommand,
  WorkspaceTabsFileContent,
} from "./workspace-tabs";
