import {
  BellRing,
  Info,
  ListChecks,
  LockKeyhole,
  Music2,
  Network,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Smile,
  UserRoundCheck,
  Users,
} from "lucide-react";
import type { SettingsTabDefinition } from "@/shared/settings-shell";
import type { RoomSettingsContext } from "./context/room-settings-context";
import {
  isRoomAdvancedSettingsVisible,
  isRoomBridgeSettingsVisible,
  isRoomPeopleSettingsVisible,
  isRoomPollHistorySettingsVisible,
} from "./model/room-advanced-settings";
import { RoomAccessSettingsTab } from "./tabs/access/room-access-settings-tab";
import { RoomAdvancedSettingsTab } from "./tabs/advanced/room-advanced-settings-tab";
import { RoomBridgesSettingsTab } from "./tabs/bridges/room-bridges-settings-tab";
import { RoomEmoticonsSettingsTab } from "./tabs/emoticons/room-emoticons-settings-tab";
import { RoomGeneralSettingsTab } from "./tabs/general/room-general-settings-tab";
import { RoomMembersSettingsTab } from "./tabs/members/room-members-settings-tab";
import { RoomNotificationsSettingsTab } from "./tabs/notifications/room-notifications-settings-tab";
import { RoomPeopleSettingsTab } from "./tabs/people/room-people-settings-tab";
import { RoomPollHistorySettingsTab } from "./tabs/poll-history/room-poll-history-settings-tab";
import { RoomRolesSettingsTab } from "./tabs/roles/room-roles-settings-tab";
import { RoomSecuritySettingsTab } from "./tabs/security/room-security-settings-tab";
import { RoomSoundboardSettingsTab } from "./tabs/soundboard/room-soundboard-settings-tab";

export type RoomSettingsTabId =
  | "advanced"
  | "general"
  | "access"
  | "bridges"
  | "emoticons"
  | "soundboard"
  | "members"
  | "notifications"
  | "access-requests"
  | "poll-history"
  | "roles"
  | "security";

export const roomSettingsTabs = [
  {
    id: "general",
    labelKey: "roomSettings.tabs.general",
    labelDefault: "General",
    icon: Info,
    order: 10,
    Component: RoomGeneralSettingsTab,
  },
  {
    id: "access",
    description: {
      key: "roomSettings.cards.access.description",
      defaultValue: "Choose who can join, read history, and find this room.",
    },
    labelKey: "roomSettings.tabs.access",
    labelDefault: "Access",
    icon: LockKeyhole,
    order: 20,
    Component: RoomAccessSettingsTab,
  },
  {
    id: "emoticons",
    description: {
      key: "roomSettings.cards.emoticons.description",
      defaultValue: "Create and manage emoji packs stored in this room.",
    },
    labelKey: "roomSettings.tabs.emoticons",
    labelDefault: "Emoticons",
    icon: Smile,
    order: 30,
    Component: RoomEmoticonsSettingsTab,
  },
  {
    id: "soundboard",
    description: {
      key: "roomSettings.cards.soundboard.description",
      defaultValue: "Manage room soundboard packs and voice call moderation rules.",
    },
    labelKey: "roomSettings.tabs.soundboard",
    labelDefault: "Soundboard",
    icon: Music2,
    order: 32,
    Component: RoomSoundboardSettingsTab,
  },
  {
    id: "notifications",
    description: {
      key: "roomSettings.cards.notifications.description",
      defaultValue: "Choose this room's notification mode and sound.",
    },
    labelKey: "roomSettings.tabs.notifications",
    labelDefault: "Notifications",
    icon: BellRing,
    order: 35,
    Component: RoomNotificationsSettingsTab,
  },
  {
    id: "members",
    description: {
      key: "roomSettings.cards.members.description",
      defaultValue: "See who is in this room and manage member roles when permitted.",
    },
    labelKey: "roomSettings.tabs.members",
    labelDefault: "Members",
    icon: Users,
    order: 40,
    Component: RoomMembersSettingsTab,
  },
  {
    id: "access-requests",
    description: {
      key: "roomSettings.cards.accessRequests.description",
      defaultValue: "Review people waiting to join this room.",
    },
    labelKey: "roomSettings.tabs.accessRequests",
    labelDefault: "Access Requests",
    icon: UserRoundCheck,
    order: 42,
    isVisible: isRoomPeopleSettingsVisible,
    Component: RoomPeopleSettingsTab,
  },
  {
    id: "roles",
    description: {
      key: "roomSettings.cards.roles.description",
      defaultValue: "These permissions apply to everyone in this room. To change one person’s role, open Members.",
    },
    labelKey: "roomSettings.tabs.roles",
    labelDefault: "Roles",
    icon: ShieldCheck,
    order: 45,
    Component: RoomRolesSettingsTab,
  },
  {
    id: "bridges",
    description: {
      key: "roomSettings.cards.bridges.description",
      defaultValue: "Inspect bridge connections and their Matrix state.",
    },
    labelKey: "roomSettings.tabs.bridges",
    labelDefault: "Bridges",
    icon: Network,
    order: 47,
    isVisible: isRoomBridgeSettingsVisible,
    Component: RoomBridgesSettingsTab,
  },
  {
    id: "poll-history",
    description: {
      key: "roomSettings.cards.pollHistory.description",
      defaultValue: "Review polls discovered in this room's timeline.",
    },
    labelKey: "roomSettings.tabs.pollHistory",
    labelDefault: "Poll History",
    icon: ListChecks,
    order: 48,
    isVisible: isRoomPollHistorySettingsVisible,
    Component: RoomPollHistorySettingsTab,
  },
  {
    id: "security",
    description: {
      key: "roomSettings.cards.security.description",
      defaultValue: "Review encryption, identifiers, and room-version metadata.",
    },
    labelKey: "roomSettings.tabs.security",
    labelDefault: "Security",
    icon: Shield,
    order: 50,
    Component: RoomSecuritySettingsTab,
  },
  {
    id: "advanced",
    description: {
      key: "roomSettings.cards.advanced.description",
      defaultValue: "Inspect compatibility and upgrade this room.",
    },
    labelKey: "roomSettings.tabs.advanced",
    labelDefault: "Advanced",
    icon: SlidersHorizontal,
    order: 60,
    isVisible: isRoomAdvancedSettingsVisible,
    Component: RoomAdvancedSettingsTab,
  },
] satisfies ReadonlyArray<SettingsTabDefinition<RoomSettingsContext, RoomSettingsTabId>>;
