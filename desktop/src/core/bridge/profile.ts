import { commands } from "../../generated/bindings";
import type { MyProfile, UserProfile, UsernameStyle } from "../../generated/bindings";
import { getElectronApi } from "../platform/electron-api";
import { takeUploadGrant } from "../platform/upload-files";
import type {
  AccountEmoticonState,
  EmoticonUsage,
  ProfileFieldSupport,
} from "../types";
import { rethrowCommandError, unwrap } from "./common";

export async function setUsernameStyle(clientId: string, style: UsernameStyle): Promise<UsernameStyle | null> {
  return unwrap(await commands.setUsernameStyle(clientId, style));
}

export async function clearUsernameStyle(clientId: string): Promise<UsernameStyle | null> {
  return unwrap(await commands.clearUsernameStyle(clientId));
}

export async function getMyProfile(clientId?: string | null): Promise<MyProfile> {
  return unwrap(await commands.getMyProfile(clientId ?? null));
}

export async function getUserProfile(
  clientId: string,
  userId: string,
): Promise<UserProfile> {
  return unwrap(await commands.getUserProfile(clientId, userId));
}

export async function getProfileFieldSupport(
  clientId: string,
): Promise<ProfileFieldSupport> {
  return unwrap(await commands.getProfileFieldSupport(clientId));
}

export async function setDisplayName(
  clientId: string,
  displayName: string,
): Promise<void> {
  unwrap(await commands.setDisplayName(clientId, displayName));
}

export async function setAvatar(
  clientId: string,
  avatarBytes: number[],
  mimeType: string,
): Promise<void> {
  unwrap(await commands.setAvatar(clientId, avatarBytes, mimeType));
}

export async function removeAvatar(clientId: string): Promise<void> {
  unwrap(await commands.removeAvatar(clientId));
}

export async function removeProfileBanner(clientId: string): Promise<void> {
  unwrap(await commands.removeProfileBanner(clientId));
}

export async function removeMemberCardBackground(clientId: string): Promise<void> {
  unwrap(await commands.removeMemberCardBackground(clientId));
}

export async function setProfileStatus(
  clientId: string,
  status: string | null,
): Promise<void> {
  unwrap(await commands.setProfileStatus(clientId, status));
}

export async function setProfileBio(
  clientId: string,
  bio: string | null,
): Promise<void> {
  unwrap(await commands.setProfileBio(clientId, bio));
}

export async function getAccountEmoticonState(
  clientId: string,
): Promise<AccountEmoticonState> {
  return unwrap(await commands.getAccountEmoticonState(clientId));
}

export async function createAccountEmoticonPack(
  clientId: string,
  name: string,
  usage: EmoticonUsage,
  avatarBytes?: number[] | null,
  avatarMimeType?: string | null,
): Promise<void> {
  unwrap(
    await commands.createAccountEmoticonPack(
      clientId,
      name,
      usage,
      avatarBytes ?? null,
      avatarMimeType ?? null,
    ),
  );
}

export async function createAccountEmoticonPackFile(
  clientId: string,
  name: string,
  usage: EmoticonUsage,
  avatarFile: File,
): Promise<void> {
  const api = getElectronApi();
  const mimeType = avatarFile.type || "application/octet-stream";
  if (api?.uploadEmoticonFile) {
    try {
      await api.uploadEmoticonFile({
        ...takeUploadGrant(avatarFile),
        kind: "create-account-pack",
        clientId,
        name,
        usage,
        file: avatarFile,
        mimeType,
      });
      return;
    } catch (error) {
      rethrowCommandError(error);
    }
  }
  const bytes = Array.from(new Uint8Array(await avatarFile.arrayBuffer()));
  await createAccountEmoticonPack(clientId, name, usage, bytes, mimeType);
}

export async function updateAccountEmoticonPack(
  clientId: string,
  stateKey: string,
  name: string,
  usage: EmoticonUsage,
  avatarBytes?: number[] | null,
  avatarMimeType?: string | null,
): Promise<void> {
  unwrap(
    await commands.updateAccountEmoticonPack(
      clientId,
      stateKey,
      name,
      usage,
      avatarBytes ?? null,
      avatarMimeType ?? null,
    ),
  );
}

export async function updateAccountEmoticonPackFile(
  clientId: string,
  stateKey: string,
  name: string,
  usage: EmoticonUsage,
  avatarFile: File,
): Promise<void> {
  const api = getElectronApi();
  const mimeType = avatarFile.type || "application/octet-stream";
  if (api?.uploadEmoticonFile) {
    try {
      await api.uploadEmoticonFile({
        ...takeUploadGrant(avatarFile),
        kind: "update-account-pack",
        clientId,
        stateKey,
        name,
        usage,
        file: avatarFile,
        mimeType,
      });
      return;
    } catch (error) {
      rethrowCommandError(error);
    }
  }
  const bytes = Array.from(new Uint8Array(await avatarFile.arrayBuffer()));
  await updateAccountEmoticonPack(clientId, stateKey, name, usage, bytes, mimeType);
}

export async function deleteAccountEmoticonPack(
  clientId: string,
  stateKey: string,
): Promise<void> {
  unwrap(await commands.deleteAccountEmoticonPack(clientId, stateKey));
}

export async function createAccountEmoticon(
  clientId: string,
  stateKey: string,
  shortcode: string,
  usage: EmoticonUsage,
  data: number[],
  mimeType: string,
): Promise<void> {
  unwrap(
    await commands.createAccountEmoticon(
      clientId,
      stateKey,
      shortcode,
      usage,
      data,
      mimeType,
    ),
  );
}

export async function createAccountEmoticonFile(
  clientId: string,
  stateKey: string,
  shortcode: string,
  usage: EmoticonUsage,
  file: File,
): Promise<void> {
  const api = getElectronApi();
  const mimeType = file.type || "application/octet-stream";
  if (api?.uploadEmoticonFile) {
    try {
      await api.uploadEmoticonFile({
        ...takeUploadGrant(file),
        kind: "create-account-emoticon",
        clientId,
        stateKey,
        shortcode,
        usage,
        file,
        mimeType,
      });
      return;
    } catch (error) {
      rethrowCommandError(error);
    }
  }
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
  await createAccountEmoticon(clientId, stateKey, shortcode, usage, bytes, mimeType);
}

export async function updateAccountEmoticon(
  clientId: string,
  stateKey: string,
  previousShortcode: string,
  shortcode: string,
  usage: EmoticonUsage,
  data?: number[] | null,
  mimeType?: string | null,
): Promise<void> {
  unwrap(
    await commands.updateAccountEmoticon(
      clientId,
      stateKey,
      previousShortcode,
      shortcode,
      usage,
      data ?? null,
      mimeType ?? null,
    ),
  );
}

export async function updateAccountEmoticonFile(
  clientId: string,
  stateKey: string,
  previousShortcode: string,
  shortcode: string,
  usage: EmoticonUsage,
  file: File,
): Promise<void> {
  const api = getElectronApi();
  const mimeType = file.type || "application/octet-stream";
  if (api?.uploadEmoticonFile) {
    try {
      await api.uploadEmoticonFile({
        ...takeUploadGrant(file),
        kind: "update-account-emoticon",
        clientId,
        stateKey,
        previousShortcode,
        shortcode,
        usage,
        file,
        mimeType,
      });
      return;
    } catch (error) {
      rethrowCommandError(error);
    }
  }
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
  await updateAccountEmoticon(
    clientId,
    stateKey,
    previousShortcode,
    shortcode,
    usage,
    bytes,
    mimeType,
  );
}

export async function deleteAccountEmoticon(
  clientId: string,
  stateKey: string,
  shortcode: string,
): Promise<void> {
  unwrap(await commands.deleteAccountEmoticon(clientId, stateKey, shortcode));
}

export async function removeGlobalEmoticonPack(
  clientId: string,
  roomId: string,
  stateKey: string,
): Promise<void> {
  unwrap(await commands.removeGlobalEmoticonPack(clientId, roomId, stateKey));
}

export async function addGlobalEmoticonPack(
  clientId: string,
  roomId: string,
  stateKey: string,
): Promise<void> {
  unwrap(await commands.addGlobalEmoticonPack(clientId, roomId, stateKey));
}
