"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  Circle,
  CircleDot,
  Cloud,
  GripVertical,
  LoaderCircle,
  Pencil,
  Plus,
  Server,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";

import type { ServerProfile } from "@desktop/shared/contracts";
import {
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from "@agw/components";
import { OidcServerLogin } from "./oidc-server-login";
import { buildSettingsHref } from "./app-shell-routing";
import { useExtensionRuntime } from "../extensions/extension-host-provider";
import { useDesktopRuntime } from "../runtime-provider";

type ProfileDraft = {
  id: string | null;
  kind: ServerProfile["kind"];
  name: string;
  baseUrl: string;
  token: string;
  allowInsecureHttp: boolean;
};

const NEW_REMOTE_DRAFT: ProfileDraft = {
  id: null,
  kind: "remote",
  name: "Remote",
  baseUrl: "https://",
  token: "",
  allowInsecureHttp: false,
};

function normalizeHttpUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Server URL must use HTTP or HTTPS.");
  }
  url.pathname = url.pathname.replace(/\/+$/u, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/u, "");
}

export function ServerProfilesPanel() {
  const desktop = useDesktopRuntime();
  const router = useRouter();
  const extensionHost = useExtensionRuntime()?.host ?? null;
  const settings = desktop.runtimeState?.settings;
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [draft, setDraft] = React.useState<ProfileDraft>({ ...NEW_REMOTE_DRAFT });
  const [busy, setBusy] = React.useState(false);
  const [activatingId, setActivatingId] = React.useState<string | null>(null);
  const activationPending = React.useRef(false);
  const [draggedId, setDraggedId] = React.useState<string | null>(null);
  const [targetIndex, setTargetIndex] = React.useState<number | null>(null);

  const endDrag = () => {
    setDraggedId(null);
    setTargetIndex(null);
  };

  const moveProfile = async (id: string, index: number) => {
    const target = settings?.profiles[index];
    if (busy || !target || target.id === id) return;
    setBusy(true);
    try {
      await desktop.saveSettings({ moveProfile: { id, index } });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to reorder Servers");
    } finally {
      setBusy(false);
    }
  };

  const activateProfile = async (profile: ServerProfile) => {
    if (!settings || busy || activationPending.current || profile.id === settings.activeServerId)
      return;

    activationPending.current = true;
    setBusy(true);
    try {
      if (extensionHost && !(await extensionHost.confirmDiscardUnsaved())) return;

      setActivatingId(profile.id);
      await desktop.saveSettings({ activeServerId: profile.id });
      const { pathname, search, hash } = window.location;
      router.replace(buildSettingsHref(`${pathname}${search}${hash}`, "/desktop/chat/"), {
        scroll: false,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to activate Server");
    } finally {
      activationPending.current = false;
      setActivatingId(null);
      setBusy(false);
    }
  };

  const openAddRemote = () => {
    setDraft({ ...NEW_REMOTE_DRAFT });
    setDialogOpen(true);
  };

  const openEditProfile = (profile: ServerProfile) => {
    setDraft({
      id: profile.id,
      kind: profile.kind,
      name: profile.name,
      baseUrl: profile.baseUrl,
      token: "",
      allowInsecureHttp: profile.allowInsecureHttp,
    });
    setDialogOpen(true);
  };

  const saveProfile = async () => {
    if (!settings) return;
    setBusy(true);
    try {
      const baseUrl = normalizeHttpUrl(draft.baseUrl);
      if (draft.kind === "remote" && baseUrl.startsWith("http://") && !draft.allowInsecureHttp) {
        throw new Error("Remote HTTP requires explicit consent.");
      }

      const profileId = draft.id ?? `remote-${crypto.randomUUID()}`;
      const profile: ServerProfile = {
        id: profileId,
        kind: draft.kind,
        name: draft.name.trim() || (draft.kind === "local" ? "Local" : "Remote"),
        baseUrl,
        apiMajorVersion: 1,
        allowInsecureHttp: draft.kind === "local" ? true : draft.allowInsecureHttp,
      };
      const profileExists = settings.profiles.some((item) => item.id === profileId);
      const profiles = profileExists
        ? settings.profiles.map((item) => (item.id === profileId ? profile : item))
        : [...settings.profiles, profile];

      if (profile.kind === "remote" && draft.token.trim()) {
        await window.agwDesktop?.saveToken(profileId, draft.token.trim());
      }
      await desktop.saveSettings({ profiles });

      setDialogOpen(false);
      setDraft({ ...NEW_REMOTE_DRAFT });
      toast.success(profileExists ? "Server profile updated" : "Remote Server added");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to save Server profile");
    } finally {
      setBusy(false);
    }
  };

  const deleteProfile = async (profile: ServerProfile) => {
    if (!settings || profile.kind === "local") return;
    if (!window.confirm(`Delete the Server profile “${profile.name}”?`)) return;

    setBusy(true);
    try {
      await desktop.saveSettings({
        profiles: settings.profiles.filter((item) => item.id !== profile.id),
      });
      await window.agwDesktop?.deleteToken(profile.id);
      toast.success("Server profile deleted");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to delete Server profile");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section id="local-server" className="agw-settings-section agw-server-settings">
        <div className="agw-settings-header">
          <p className="agw-section-label">Others</p>
          <div className="flex items-start justify-between gap-4">
            <div className="agw-settings-header">
              <h1 className="agw-page-title">Servers</h1>
              <p className="agw-page-description">
                Manage Server profiles, close behavior, package details, and uninstall data.
              </p>
            </div>
            <Button
              type="button"
              size="icon-sm"
              className="agw-server-add"
              aria-label="Add remote Server"
              title="Add remote Server"
              disabled={!settings || busy}
              onClick={openAddRemote}
            >
              <Plus className="size-4" />
            </Button>
          </div>
        </div>

        <Card className="agw-server-list gap-0 overflow-hidden py-0 shadow-none">
          <CardContent className="p-0">
            {!settings ? (
              <div className="p-4 text-sm text-muted-foreground">Loading Server profiles…</div>
            ) : (
              settings.profiles.map((profile, index) => {
                const active = profile.id === settings.activeServerId;
                const ProfileIcon = profile.kind === "remote" ? Cloud : Server;
                const canDrag = settings.profiles.length > 1 && !busy;
                return (
                  <div
                    key={profile.id}
                    className="agw-server-row grid gap-2 border-b px-4 py-3 last:border-b-0 data-[dragging=true]:opacity-50 data-[target=true]:bg-muted sm:grid-cols-[minmax(0,0.9fr)_7rem_minmax(0,1.5fr)_auto] sm:items-center"
                    data-active={active}
                    data-dragging={draggedId === profile.id}
                    data-target={targetIndex === index && draggedId !== profile.id}
                    onDragOver={(event) => {
                      if (!draggedId || !canDrag) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      setTargetIndex(index);
                    }}
                    onDragLeave={(event) => {
                      const next = event.relatedTarget;
                      if (next instanceof Node && event.currentTarget.contains(next)) return;
                      setTargetIndex((current) => (current === index ? null : current));
                    }}
                    onDrop={(event) => {
                      if (!draggedId) return;
                      event.preventDefault();
                      endDrag();
                      void moveProfile(draggedId, index);
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {settings.profiles.length > 1 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="-ml-2 shrink-0 cursor-grab text-muted-foreground active:cursor-grabbing"
                          aria-label={`Reorder ${profile.name}`}
                          aria-keyshortcuts="ArrowUp ArrowDown"
                          aria-disabled={busy}
                          title="Drag or use the up and down arrow keys to reorder"
                          draggable={canDrag}
                          onDragStart={(event) => {
                            event.dataTransfer.effectAllowed = "move";
                            event.dataTransfer.setData("application/x-agw-server", profile.id);
                            setDraggedId(profile.id);
                          }}
                          onDragEnd={endDrag}
                          onKeyDown={(event) => {
                            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                            event.preventDefault();
                            const offset = event.key === "ArrowUp" ? -1 : 1;
                            void moveProfile(profile.id, index + offset);
                          }}
                        >
                          <GripVertical className="size-4" />
                        </Button>
                      )}
                      <span className="agw-server-name truncate text-sm font-medium">
                        {profile.name}
                      </span>
                      {active ? (
                        <span className="agw-server-active shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-foreground">
                          Active
                        </span>
                      ) : null}
                    </div>
                    <span className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
                      <ProfileIcon className="size-3.5" />
                      {profile.kind === "remote" ? "Remote" : "Local"}
                    </span>
                    <span
                      className="agw-server-address min-w-0 truncate font-mono text-xs text-muted-foreground"
                      title={profile.baseUrl}
                    >
                      {profile.baseUrl}
                    </span>
                    <div className="agw-server-actions flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={
                          active ? `${profile.name} is active` : `Activate ${profile.name}`
                        }
                        title={active ? `${profile.name} is active` : `Activate ${profile.name}`}
                        aria-busy={activatingId === profile.id}
                        disabled={active || busy}
                        onClick={() => void activateProfile(profile)}
                      >
                        {activatingId === profile.id ? (
                          <LoaderCircle className="size-4 animate-spin" />
                        ) : active ? (
                          <CircleDot className="size-4" />
                        ) : (
                          <Circle className="size-4" />
                        )}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Edit ${profile.name}`}
                        title={`Edit ${profile.name}`}
                        disabled={busy}
                        onClick={() => openEditProfile(profile)}
                      >
                        <Pencil className="size-4" />
                      </Button>
                      {profile.kind === "remote" ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          aria-label={`Delete ${profile.name}`}
                          title={`Delete ${profile.name}`}
                          disabled={busy}
                          onClick={() => void deleteProfile(profile)}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      ) : null}
                    </div>
                    <OidcServerLogin profileId={profile.id} baseUrl={profile.baseUrl} />
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>
      </section>

      <Dialog
        open={dialogOpen}
        onOpenChange={(nextOpen) => {
          if (!busy) setDialogOpen(nextOpen);
        }}
      >
        <DialogContent size="md">
          <form
            className="agw-settings-fields"
            onSubmit={(event) => {
              event.preventDefault();
              void saveProfile();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {draft.kind === "remote"
                  ? "Configure a remote Server"
                  : "Configure the local Server"}
              </DialogTitle>
              <DialogDescription>
                {draft.kind === "remote"
                  ? "Connect Desktop to another Agw Server. Credentials are stored securely on this device."
                  : "Update the display name and address used for the local Agw Server."}
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-4">
              <div className="grid gap-2">
                <Label htmlFor="server-profile-name">Name</Label>
                <Input
                  id="server-profile-name"
                  value={draft.name}
                  autoFocus
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      name: event.target.value,
                    }))
                  }
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="server-profile-url">Server URL</Label>
                <Input
                  id="server-profile-url"
                  value={draft.baseUrl}
                  placeholder={draft.kind === "remote" ? "https://agw.example.com" : undefined}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      baseUrl: event.target.value,
                    }))
                  }
                />
              </div>
              {draft.kind === "remote" ? (
                <>
                  <div className="grid gap-2">
                    <Label htmlFor="server-profile-token">API token</Label>
                    <Input
                      id="server-profile-token"
                      type="password"
                      value={draft.token}
                      placeholder={draft.id ? "Leave blank to keep the saved token" : "agw_…"}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          token: event.target.value,
                        }))
                      }
                    />
                  </div>
                  <label
                    className={
                      "flex cursor-pointer items-start gap-2 rounded-xl border " +
                      "bg-muted/25 p-3 text-sm text-muted-foreground"
                    }
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={draft.allowInsecureHttp}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          allowInsecureHttp: event.target.checked,
                        }))
                      }
                    />
                    <span>
                      I understand that remote HTTP exposes the API token and traffic on the
                      network.
                    </span>
                  </label>
                </>
              ) : null}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {draft.id ? "Save changes" : "Add Server"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
