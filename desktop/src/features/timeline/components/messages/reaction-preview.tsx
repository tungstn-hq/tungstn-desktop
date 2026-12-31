import { Fragment, type Ref } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { ReactionGroup } from "@/core/types";
import { useCachedProfile } from "@/features/profile";
import { localPart } from "@/shared/user-presentation";
import { ReactionEmoji, type ReactionEmojiProps } from "./reaction-emoji";
import { formatReactionLabel } from "./reaction-key";

function SenderName({ clientId, userId }: { clientId: string; userId: string }) {
  const profile = useCachedProfile(clientId, userId, true);
  return <bdi>{profile?.display_name || localPart(userId)}</bdi>;
}

export function ReactionPreview({ reaction, clientId, roomId, roomEmoticonMap, autoplayGifs, onOpen, actionRef }: {
  reaction: ReactionGroup;
  onOpen: () => void;
  actionRef: Ref<HTMLButtonElement>;
} & Pick<ReactionEmojiProps, "clientId" | "roomId" | "roomEmoticonMap" | "autoplayGifs">) {
  const { t, i18n } = useTranslation();
  const users = reaction.senders.slice(0, 3);
  const others = Math.max(0, reaction.count - users.length);
  const label = others
    ? t("timeline.reactions.others", { count: others, defaultValue_one: "{{count}} other", defaultValue: "{{count}} others" })
    : t("timeline.reactions.view", { defaultValue: "View reactions" });
  const action = <Button ref={actionRef} type="button" variant="link" size="inline"
    className="inline h-auto whitespace-normal align-baseline font-medium text-primary" onClick={onOpen}>{label}</Button>;
  const parts = new Intl.ListFormat(i18n.resolvedLanguage, { type: "conjunction" }).formatToParts(others ? [...users, label] : users);
  const people = <span>{parts.map((part, index) => (
    <Fragment key={index}>{part.type === "literal" ? part.value : others > 0 && index === parts.length - 1
      ? action : <SenderName clientId={clientId} userId={part.value} />}</Fragment>
  ))}</span>;
  const emojiLabel = formatReactionLabel(reaction.key, roomEmoticonMap, t, { preferNativeShortcode: true });

  return <>
    <ReactionEmoji
      clientId={clientId}
      roomId={roomId}
      reactionKey={reaction.key}
      roomEmoticonMap={roomEmoticonMap}
      autoplayGifs={autoplayGifs}
      className="max-w-14 shrink-0 text-4xl"
    />
    <div className="min-w-0 text-sm leading-snug [overflow-wrap:anywhere]">
      <Trans i18nKey="timeline.reactions.preview" defaults="<emoji/> from <people/>"
        components={{ emoji: <bdi>{emojiLabel}</bdi>, people }} />
      {!others && <div className="mt-1">{action}</div>}
    </div>
  </>;
}
