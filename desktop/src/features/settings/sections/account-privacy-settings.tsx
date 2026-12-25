import { useUserContextMenu } from "@/components/user-context-menu";
import { Ban, Loader2, Search, Undo2, UserX } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { VList } from "virtua";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import * as profileBridge from "@/core/bridge/profile";
import type { IgnoredUserEntry } from "@/core/types";
import type { UserProfile } from "@/core/types";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { settings } from "@/features/settings/model/settings-registry";
import { useToggleSetting } from "@/features/settings/model/use-toggle-setting";
import { useClientStore } from "@/stores/client-store";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { colorFor } from "@/shared/user-presentation";
import { useTranslation } from "react-i18next";
import { SimpleTooltip } from "@/components/ui/tooltip";

const IGNORED_USER_ROW_HEIGHT = 56;

function ignoredUserLabel(user: IgnoredUserEntry): string {
  return user.display_name?.trim() || user.user_id;
}

function IgnoredUserRow({
  clientId,
  disabled,
  onUnignore,
  user,
}: {
  clientId: string;
  disabled: boolean;
  onUnignore: (user: IgnoredUserEntry) => void;
  user: IgnoredUserEntry;
}) {
  const { t } = useTranslation();
  const label = ignoredUserLabel(user);
  const onUserContextMenu = useUserContextMenu(clientId, user.user_id, label);

  return (
    <div className="flex h-14 min-w-0 items-center gap-3 border-b border-border/60 last:border-b-0">
      <Avatar
        userId={user.user_id}
        src={user.avatar_url}
        alt={label}
        fallback={label}
        fallbackColor={colorFor(user.user_id)}
        clientId={clientId}
        size="sm"
      />
      <div className="min-w-0 flex-1">
        <p onContextMenu={onUserContextMenu} className="truncate text-sm font-medium text-foreground">{label}</p>
        <p className="truncate text-xs text-muted-foreground">{user.user_id}</p>
      </div>
      <SimpleTooltip content={t("ignoredUsers.actions.unignoreUser", { defaultValue: "Unignore user" })}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled}
          aria-label={t("ignoredUsers.actions.unignoreUser", { defaultValue: "Unignore user" })}
          onClick={() => onUnignore(user)}
        >
          <Undo2 className="h-4 w-4" />
        </Button>
      </SimpleTooltip>
    </div>
  );
}

function IgnoredUsersPanel({ clientId }: { clientId: string | null }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [newUserId, setNewUserId] = useState("");
  const [actingUserId, setActingUserId] = useState<string | null>(null);
  const ignoredState = useIgnoredUsersStore((state) =>
    clientId ? state.byClientId[clientId] ?? null : null,
  );
  const loading = useIgnoredUsersStore((state) =>
    clientId ? state.loading[clientId] ?? false : false,
  );
  const error = useIgnoredUsersStore((state) =>
    clientId ? state.errors[clientId] ?? null : null,
  );
  const fetchIgnoredUsers = useIgnoredUsersStore((state) => state.fetchIgnoredUsers);
  const ignoreUser = useIgnoredUsersStore((state) => state.ignoreUser);
  const unignoreUser = useIgnoredUsersStore((state) => state.unignoreUser);

  useEffect(() => {
    if (!clientId) return;
    void fetchIgnoredUsers(clientId);
  }, [clientId, fetchIgnoredUsers]);

  const users = ignoredState?.users ?? [];
  const filteredUsers = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return users;
    return users.filter((user) => {
      const label = ignoredUserLabel(user).toLowerCase();
      return label.includes(needle) || user.user_id.toLowerCase().includes(needle);
    });
  }, [query, users]);

  const listHeight = Math.min(320, Math.max(IGNORED_USER_ROW_HEIGHT, filteredUsers.length * IGNORED_USER_ROW_HEIGHT));

  const handleAdd = async () => {
    if (!clientId) return;
    const userId = newUserId.trim();
    if (!userId) return;

    setActingUserId(userId);
    try {
      await ignoreUser(clientId, userId);
      setNewUserId("");
      toast.success(`Ignored ${userId}`);
    } catch (addError) {
      toast.error(addError instanceof Error ? addError.message : String(addError));
    } finally {
      setActingUserId(null);
    }
  };

  const handleUnignore = async (user: IgnoredUserEntry) => {
    if (!clientId) return;
    setActingUserId(user.user_id);
    try {
      await unignoreUser(clientId, user.user_id);
      toast.success(`Unignored ${user.user_id}`);
    } catch (removeError) {
      toast.error(removeError instanceof Error ? removeError.message : String(removeError));
    } finally {
      setActingUserId(null);
    }
  };

  if (!clientId) {
    return (
      <div className="py-3 text-sm text-muted-foreground">
        {t("settings.account.privacy.noAccount", {
          defaultValue: "No account is currently available.",
        })}
      </div>
    );
  }

  const emptyStateLabel = query.trim()
    ? t("ignoredUsers.settings.noMatches", {
        defaultValue: "No ignored users match this filter.",
      })
    : t("ignoredUsers.settings.empty", { defaultValue: "No ignored users." });
  let ignoredUsersContent: ReactNode;

  if (loading && users.length === 0) {
    ignoredUsersContent = (
      <div className="flex h-24 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t("ignoredUsers.settings.loading", { defaultValue: "Loading ignored users" })}
      </div>
    );
  } else if (filteredUsers.length > 0) {
    ignoredUsersContent = (
      <div className="overflow-hidden">
        <VList
          data={filteredUsers}
          itemSize={IGNORED_USER_ROW_HEIGHT}
          style={{ height: listHeight }}
          className="scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted"
        >
          {(user) => (
            <IgnoredUserRow
              key={user.user_id}
              clientId={clientId}
              user={user}
              disabled={actingUserId !== null}
              onUnignore={handleUnignore}
            />
          )}
        </VList>
      </div>
    );
  } else {
    ignoredUsersContent = (
      <div className="flex h-24 flex-col items-center justify-center gap-2 px-5 text-center text-sm text-muted-foreground">
        <UserX className="h-5 w-5" />
        {emptyStateLabel}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <form
        className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]"
        onSubmit={(event) => {
          event.preventDefault();
          void handleAdd();
        }}
      >
        <Input
          value={newUserId}
          onChange={(event) => setNewUserId(event.target.value)}
          placeholder={t("ignoredUsers.settings.addPlaceholder", {
            defaultValue: "@user:example.org",
          })}
          aria-label={t("ignoredUsers.settings.addLabel", {
            defaultValue: "Matrix user ID to ignore",
          })}
        />
        <Button type="submit" disabled={loading || actingUserId !== null || !newUserId.trim()}>
          {actingUserId === newUserId.trim() ? <Loader2 className="h-4 w-4 animate-spin" /> : <Ban className="h-4 w-4" />}
          {t("ignoredUsers.settings.addButton", { defaultValue: "Ignore" })}
        </Button>
      </form>

      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("ignoredUsers.settings.searchPlaceholder", {
            defaultValue: "Filter ignored users",
          })}
          className="pl-9"
        />
      </div>

      {error ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      ) : null}

      {ignoredUsersContent}
    </div>
  );
}

export function AccountPrivacySettingsSection() {
  const { t } = useTranslation();
  const activeClientId = useClientStore((state) => state.activeClientId);
  const [activeProfile, setActiveProfile] = useState<UserProfile | null>(null);
  const [loadingProfiles, setLoadingProfiles] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function loadProfiles() {
      if (!activeClientId) {
        setActiveProfile(null);
        return;
      }

      setLoadingProfiles(true);
      try {
        const profile = await profileBridge.getMyProfile(activeClientId).catch(() => null);

        if (!cancelled) {
          setActiveProfile(profile);
        }
      } finally {
        if (!cancelled) {
          setLoadingProfiles(false);
        }
      }
    }

    void loadProfiles();

    return () => {
      cancelled = true;
    };
  }, [activeClientId]);

  const settingContext = { activeClientId };
  const readReceipts = useToggleSetting(settings.account.readReceipts, settingContext);
  const showReadReceipts = useToggleSetting(settings.account.showReadReceipts, settingContext);
  const markRead = useToggleSetting(settings.account.markRead, settingContext);
  const urlTrackingCleanup = useToggleSetting(settings.account.urlTrackingCleanup, settingContext);
  const typingIndicators = useToggleSetting(
    settings.account.typingIndicators,
    settingContext,
  );

  const displayName = activeProfile?.display_name ?? activeProfile?.user_id ?? activeClientId;

  return (
    <div className="space-y-10">
      <SettingsCard
        setting={settings.account.chatPrivacy}
        description={t("settings.account.privacy.description", {
          defaultValue: "Manage per-account privacy toggles for read progress, read receipts, and typing indicators.",
        })}
      >
        {loadingProfiles ? (
          <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("settings.account.privacy.loadingAccountDetails", {
              defaultValue: "Loading account details…",
            })}
          </div>
        ) : null}

        {activeClientId ? (
          <>
            <div className="py-3 text-xs text-muted-foreground">
              {t("settings.account.privacy.editingFor", {
                defaultValue: "Editing privacy settings for",
              })}{" "}
              <span className="break-all font-medium text-foreground">{displayName}</span>.
            </div>
            <PreferenceToggleRow
              setting={settings.account.markRead}
              description={t("settings.account.privacy.markRead.description", {
                defaultValue: "Move your read marker and clear unread counts when you view messages.",
              })}
              checked={markRead.value}
              disabled={markRead.isLoading}
              onCheckedChange={(checked) => {
                void markRead.setValue(checked);
              }}
            />
            <PreferenceToggleRow
              setting={settings.account.readReceipts}
              description={t("settings.account.privacy.readReceipts.description", {
                defaultValue: "Let other room members know when you have read their messages. When off, read progress stays private.",
              })}
              checked={readReceipts.value}
              disabled={readReceipts.isLoading}
              onCheckedChange={(checked) => {
                void readReceipts.setValue(checked);
              }}
            />
            <PreferenceToggleRow
              setting={settings.account.showReadReceipts}
              description={t("settings.account.privacy.showReadReceipts.description", {
                defaultValue: "Show who has read messages in your chats. Turning this off only hides receipt indicators for you.",
              })}
              checked={showReadReceipts.value}
              disabled={showReadReceipts.isLoading}
              onCheckedChange={(checked) => {
                void showReadReceipts.setValue(checked);
              }}
            />
            <PreferenceToggleRow
              setting={settings.account.typingIndicators}
              description={t("settings.account.privacy.typingIndicator.description", {
                defaultValue: "Let other room members know when you are typing a message.",
              })}
              checked={typingIndicators.value}
              disabled={typingIndicators.isLoading}
              onCheckedChange={(checked) => {
                void typingIndicators.setValue(checked);
              }}
            />
            <PreferenceToggleRow
              setting={settings.account.urlTrackingCleanup}
              description={t("settings.account.privacy.urlTrackingCleanup.description", {
                defaultValue: "Remove known tracking and affiliate parameters from pasted and sent messages, displayed and copied links, and link previews. Turning this off restores received links, but cannot restore removed text in drafts or sent messages.",
              })}
              checked={urlTrackingCleanup.value}
              disabled={urlTrackingCleanup.isLoading}
              onCheckedChange={(checked) => { void urlTrackingCleanup.setValue(checked); }}
            />
          </>
        ) : (
          <div className="py-3 text-sm text-muted-foreground">
            {t("settings.account.privacy.noAccount", {
              defaultValue: "No account is currently available.",
            })}
          </div>
        )}
      </SettingsCard>
      <SettingsCard
        setting={settings.account.ignoredUsers}
        description={t("ignoredUsers.settings.description", {
          defaultValue: "Manage people whose future messages and invites should be ignored for this account.",
        })}
      >
        <IgnoredUsersPanel clientId={activeClientId} />
      </SettingsCard>
    </div>
  );
}
