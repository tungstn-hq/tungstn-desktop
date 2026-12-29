import { useState } from "react";
import { useTranslation } from "react-i18next";
import { VList } from "virtua";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { StatusPanel } from "@/components/ui/status-panel";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { MessageReaction, ReactionGroup } from "@/core/types";
import { StyledUserName, useCachedProfile } from "@/features/profile";
import { colorFor, localPart } from "@/shared/user-presentation";
import { reactionShortcode } from "../emoji-mart-frequent";
import { ReactionEmoji, type ReactionEmojiProps } from "./reaction-emoji";
import { useMessageReactions } from "./use-message-reactions";

function ReactorRow({ clientId, userId, member }: {
  clientId: string;
  userId: string;
  member?: Pick<MessageReaction, "displayName" | "avatarUrl">;
}) {
  const profile = useCachedProfile(clientId, userId, true);
  const name = member?.displayName || profile?.display_name || localPart(userId);
  return <div role="listitem" data-username-hover className="flex h-14 min-w-0 items-center gap-3 px-3 sm:px-4">
    <Avatar userId={userId} clientId={clientId} src={member?.avatarUrl ?? profile?.avatar_url} alt=""
      fallback={name} fallbackColor={colorFor(userId)} size="lg" />
    <div className="min-w-0">
      <div className="min-w-0 whitespace-nowrap text-sm font-semibold text-foreground" dir="auto">
        <StyledUserName clientId={clientId} userId={userId} text={name} style={profile?.username_style} surface="member" />
      </div>
      <div className="truncate text-xs text-muted-foreground" title={userId}>{userId}</div>
    </div>
  </div>;
}

interface Props extends Pick<ReactionEmojiProps, "clientId" | "roomId" | "roomEmoticonMap"> {
  eventId: string;
  reactions: ReactionGroup[];
  initialKey: string;
  onClose: () => void;
  restoreFocus: () => void;
}

export function ReactionDetailsDialog({ clientId, roomId, eventId, reactions, initialKey, roomEmoticonMap, onClose, restoreFocus }: Props) {
  const { t, i18n } = useTranslation();
  const [selectedKey, setSelectedKey] = useState(initialKey);
  const { groups, profiles, status, retry } = useMessageReactions(clientId, roomId, eventId, reactions);
  const selected = groups.find(group => group.key === selectedKey) ?? groups[0];
  const title = t("timeline.reactions.title", { defaultValue: "Reactions" });
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent aria-describedby={undefined}
      className="flex h-[min(38rem,calc(100dvh-2rem))] w-[calc(100%-2rem)] max-w-lg flex-col overflow-hidden p-0"
      onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }}>
      <DialogHeader className="mb-0 shrink-0 border-b border-border py-4 pl-5 pr-12">
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      {status === "error" && <StatusPanel layout="banner" variant="warning" role="alert" action={
        <Button type="button" size="xs" variant="outline" onClick={retry}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>
      }>{t("timeline.reactions.loadFailed", { defaultValue: "Couldn’t load all reactions." })}</StatusPanel>}
      {status === "loading" && <p role="status" className="px-4 pt-2 text-xs text-muted-foreground">
        {t("timeline.reactions.loading", { defaultValue: "Loading reactions…" })}
      </p>}
      {selected ? <Tabs orientation="vertical" value={selected.key} onValueChange={setSelectedKey} className="flex min-h-0 flex-1 py-3">
        <TabsList aria-label={title} className="min-w-20 max-w-[40%] shrink-0 overflow-y-auto rounded-none border-r border-border px-2 sm:min-w-24">
          {groups.map(({ key, senders }) => <TabsTrigger key={key} value={key}
            aria-label={t("timeline.reactions.summary", { defaultValue: "{{emoji}}, {{count}} reactions", defaultValue_one: "{{emoji}}, {{count}} reaction", emoji: reactionShortcode(key), count: senders.length })}
            className="min-h-9 shrink-0 justify-start gap-1.5 px-2 tabular-nums">
            <ReactionEmoji clientId={clientId} roomId={roomId} reactionKey={key} roomEmoticonMap={roomEmoticonMap} className="max-w-8 text-xl" />
            <span>{senders.length.toLocaleString(i18n.resolvedLanguage)}</span>
          </TabsTrigger>)}
        </TabsList>
        <TabsContent value={selected.key} className="min-h-0 min-w-0 flex-1">
          <VList key={selected.key} data={selected.senders} itemSize={56} bufferSize={224} className="h-full"
            role="list" aria-label={t("timeline.reactions.senders", { defaultValue: "People who reacted with {{emoji}}", emoji: reactionShortcode(selected.key) })}>
            {userId => <ReactorRow key={userId} userId={userId} clientId={clientId} member={profiles.get(userId)} />}
          </VList>
        </TabsContent>
      </Tabs> : status === "ready" && <p className="p-5 text-sm text-muted-foreground">
        {t("timeline.reactions.empty", { defaultValue: "No reactions." })}
      </p>}
    </DialogContent>
  </Dialog>;
}
