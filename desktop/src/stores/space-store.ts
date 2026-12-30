/**
 * Space store: space list, active space selection, and space joining.
 */

import { useNavigationStore } from "@/features/navigation/navigation-store";
import { workspaceGeneration } from "./workspace-generation";
import { create } from "zustand";
import { joinRoomByAddress } from "@/core/bridge/rooms";
import { getSpaceRoomFilters, getSpaces } from "@/core/bridge/spaces";
import type { SpaceRoomFilter, SpaceSummary } from "@/core/types";
import { preloadImage } from "@/shared/image-load-cache";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { retainEqualValue } from "@/lib/retain-equal-value";
import { createSingleFlightByKey } from "@/lib/single-flight";

export type ActiveMetaSpace = "otherRooms";

export interface SpaceNavigationItem {
  clientId: string;
  spaceId: string;
  displayName: string;
}

interface SpaceState {
  spaces: SpaceSummary[];
  roomFilters: SpaceRoomFilter[];
  activeSpaceId: string | null;
  activeSpacePath: SpaceNavigationItem[];
  activeMetaSpace: ActiveMetaSpace | null;
  isLoading: boolean;
  hasInitialized: boolean;
  error: string | null;

  // Actions
  reset: () => void;
  fetchSpaces: (clientId?: string | null) => Promise<void>;
  upsertSpace: (space: SpaceSummary) => void;
  removeSpace: (
    clientId: string,
    spaceId: string,
    options?: { preserveActive?: boolean },
  ) => void;
  setActiveSpace: (
    spaceId: string | null,
    path?: SpaceNavigationItem[],
  ) => void;
  setActiveOtherRooms: () => void;
  joinByAddress: (address: string, clientId?: string | null) => Promise<string>;
}

function preloadSpaceImages(space: SpaceSummary): void {
  for (const source of [space.avatar_url, space.banner_url]) {
    const url = scopedMediaUrl(space.client_id, source);
    if (url) preloadImage(url);
  }
}

let spacesRequest = 0;
const spacesFetchSingleFlight = createSingleFlightByKey();

export const useSpaceStore = create<SpaceState>((set, get) => ({
  spaces: [],
  roomFilters: [],
  activeSpaceId: null,
  activeSpacePath: [],
  activeMetaSpace: null,
  isLoading: false,
  hasInitialized: false,
  error: null,

  reset: () => {
    spacesRequest += 1;
    spacesFetchSingleFlight.clear();
    set({
      spaces: [],
      roomFilters: [],
      activeSpaceId: null,
      activeSpacePath: [],
      activeMetaSpace: null,
      isLoading: false,
      hasInitialized: false,
      error: null,
    });
  },

  fetchSpaces: async (clientId) => {
    if (!clientId) {
      spacesRequest += 1;
      spacesFetchSingleFlight.clear();
      set({
        spaces: [],
        roomFilters: [],
        activeSpaceId: null,
        activeSpacePath: [],
        activeMetaSpace: null,
        isLoading: false,
        hasInitialized: true,
      });
      return;
    }

    await spacesFetchSingleFlight.run(clientId, async () => {
      const generation = workspaceGeneration();
      const request = ++spacesRequest;
      set({ isLoading: true, error: null });
      try {
        const [spaces, roomFilters] = await Promise.all([
          getSpaces(clientId),
          getSpaceRoomFilters(clientId),
        ]);
        if (generation !== workspaceGeneration() || request !== spacesRequest) return;
        set((state) => ({
          spaces: retainEqualValue(state.spaces, spaces),
          roomFilters: retainEqualValue(state.roomFilters, roomFilters),
          isLoading: false,
          hasInitialized: true,
        }));
        for (const space of spaces) {
          preloadSpaceImages(space);
        }
      } catch {
        if (generation !== workspaceGeneration() || request !== spacesRequest) return;
        set({ isLoading: false, error: "unavailable" });
      }
    });
  },

  upsertSpace: (space) => {
    preloadSpaceImages(space);
    set((state) => {
      const index = state.spaces.findIndex(
        (entry) => entry.client_id === space.client_id && entry.space_id === space.space_id,
      );
      if (index === -1) {
        return { spaces: [...state.spaces, space], hasInitialized: true };
      }

      const existing = state.spaces[index]!;
      const retained = retainEqualValue(existing, space);
      if (retained === existing && state.hasInitialized) return state;
      const spaces = [...state.spaces];
      spaces[index] = retained;
      return { spaces, hasInitialized: true };
    });
  },

  removeSpace: (clientId, spaceId, options) => {
    if (options?.preserveActive && get().activeSpaceId === spaceId) {
      return;
    }

    set((state) => ({
      spaces: state.spaces.filter(
        (entry) => entry.client_id !== clientId || entry.space_id !== spaceId,
      ),
      roomFilters: state.roomFilters.filter(
        (entry) => entry.client_id !== clientId || entry.space_id !== spaceId,
      ),
      activeSpaceId: state.activeSpaceId === spaceId ? null : state.activeSpaceId,
      activeSpacePath:
        state.activeSpaceId === spaceId ? [] : state.activeSpacePath,
      activeMetaSpace: state.activeSpaceId === spaceId ? null : state.activeMetaSpace,
      hasInitialized: true,
    }));
  },

  setActiveSpace: (spaceId, path) => {
    useNavigationStore.getState().record(spaceId ? { kind: "space", spaceId } : { kind: "inbox" });
    const selected = spaceId
      ? get().spaces.find((space) => space.space_id === spaceId)
      : null;
    let activeSpacePath: SpaceNavigationItem[] = [];
    if (spaceId && path) {
      activeSpacePath = path;
    } else if (spaceId && selected) {
      activeSpacePath = [{
        clientId: selected.client_id,
        spaceId: selected.space_id,
        displayName: selected.display_name,
      }];
    }
    set({
      activeSpaceId: spaceId,
      activeSpacePath,
      activeMetaSpace: null,
    });
  },

  setActiveOtherRooms: () => {
    useNavigationStore.getState().record({ kind: "otherRooms" });
    set({
      activeSpaceId: null,
      activeSpacePath: [],
      activeMetaSpace: "otherRooms",
    });
  },

  joinByAddress: async (address: string, clientId?: string | null) => {
    return joinRoomByAddress(address, clientId);
  },
}));
