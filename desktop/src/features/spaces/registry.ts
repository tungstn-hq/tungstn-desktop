import {
  Info,
  LockKeyhole,
  Music2,
  Network,
  ShieldCheck,
  SlidersHorizontal,
  Smile,
  UserRoundCheck,
  Users,
} from "lucide-react";
import type { SettingsTabDefinition } from "@/shared/settings-shell";
import type { SpaceSettingsContext } from "./context/space-settings-context";
import { isSpaceAccessRequestsVisible } from "./model/space-settings";
import { SpaceAccessSettingsTab } from "./tabs/access/space-access-settings-tab";
import { SpaceAccessRequestsTab } from "./tabs/access-requests/space-access-requests-tab";
import { SpaceAdvancedSettingsTab } from "./tabs/advanced/space-advanced-settings-tab";
import { SpaceContentsSettingsTab } from "./tabs/contents/space-contents-settings-tab";
import { SpaceEmoticonsSettingsTab } from "./tabs/emoticons/space-emoticons-settings-tab";
import { SpaceGeneralSettingsTab } from "./tabs/general/space-general-settings-tab";
import { SpaceMembersSettingsTab } from "./tabs/members/space-members-settings-tab";
import { SpaceRolesSettingsTab } from "./tabs/roles/space-roles-settings-tab";
import { SpaceSoundboardSettingsTab } from "./tabs/soundboard/space-soundboard-settings-tab";

export type SpaceSettingsTabId =
  | "general"
  | "visibility"
  | "contents"
  | "soundboard"
  | "emoticons"
  | "members"
  | "access-requests"
  | "roles"
  | "advanced";

export const spaceSettingsTabs = [
  {
    id: "general",
    labelKey: "spaceSettings.tabs.general",
    labelDefault: "General",
    icon: Info,
    order: 10,
    Component: SpaceGeneralSettingsTab,
  },
  {
    id: "visibility",
    description: {
      key: "spaceSettings.cards.visibility.description",
      defaultValue: "Choose who can join, read history, and find this space.",
    },
    labelKey: "spaceSettings.tabs.visibility",
    labelDefault: "Access",
    icon: LockKeyhole,
    order: 20,
    Component: SpaceAccessSettingsTab,
  },
  {
    id: "contents",
    description: {
      key: "spaceSettings.cards.contents.description",
      defaultValue: "Review and organize the rooms advertised by this space.",
    },
    labelKey: "spaceSettings.tabs.contents",
    labelDefault: "Contents",
    icon: Network,
    order: 30,
    Component: SpaceContentsSettingsTab,
  },
  {
    id: "soundboard",
    description: {
      key: "spaceSettings.cards.soundboard.description",
      defaultValue: "Manage Space-wide soundboard packs inherited by child rooms.",
    },
    labelKey: "spaceSettings.tabs.soundboard",
    labelDefault: "Soundboard",
    icon: Music2,
    order: 35,
    Component: SpaceSoundboardSettingsTab,
  },
  {
    id: "emoticons",
    description: {
      key: "spaceSettings.cards.emoticons.description",
      defaultValue: "Manage Space-wide emoji and sticker packs inherited by child rooms.",
    },
    labelKey: "spaceSettings.tabs.emoticons",
    labelDefault: "Emoticons",
    icon: Smile,
    order: 36,
    Component: SpaceEmoticonsSettingsTab,
  },
  {
    id: "members",
    description: {
      key: "spaceSettings.cards.members.description",
      defaultValue: "See who is in this space and manage space roles. Roles and removals apply to this space only, not individual rooms.",
    },
    labelKey: "spaceSettings.tabs.members",
    labelDefault: "Members",
    icon: Users,
    order: 40,
    Component: SpaceMembersSettingsTab,
  },
  {
    id: "access-requests",
    description: {
      key: "spaceSettings.cards.accessRequests.description",
      defaultValue: "Review people waiting to join this space.",
    },
    labelKey: "spaceSettings.tabs.accessRequests",
    labelDefault: "Access Requests",
    icon: UserRoundCheck,
    order: 42,
    isVisible: isSpaceAccessRequestsVisible,
    Component: SpaceAccessRequestsTab,
  },
  {
    id: "roles",
    description: {
      key: "spaceSettings.cards.roles.description",
      defaultValue: "These permissions apply to the space itself. Each room in it has its own permissions.",
    },
    labelKey: "spaceSettings.tabs.roles",
    labelDefault: "Roles",
    icon: ShieldCheck,
    order: 45,
    Component: SpaceRolesSettingsTab,
  },
  {
    id: "advanced",
    description: {
      key: "spaceSettings.cards.advanced.description",
      defaultValue: "Inspect protocol identifiers, compatibility, and upgrade this space.",
    },
    labelKey: "spaceSettings.tabs.advanced",
    labelDefault: "Advanced",
    icon: SlidersHorizontal,
    order: 50,
    Component: SpaceAdvancedSettingsTab,
  },
] satisfies ReadonlyArray<SettingsTabDefinition<SpaceSettingsContext, SpaceSettingsTabId>>;
