import { create } from "zustand";
import type { TimelineView } from "@/core/types";
import { makeTimelineView, timelineViewKey } from "./timeline-read-receipts-store";

export interface ReadReceiptPopoverTarget {
  clientId: string;
  roomId: string;
  threadRootId?: string;
  view: TimelineView;
  viewKey: string;
  remoteEventId: string;
  senderId: string;
  triggerEl: HTMLButtonElement;
}

export interface OpenReadReceiptPopoverParams {
  clientId: string;
  roomId: string;
  threadRootId?: string;
  remoteEventId: string;
  senderId: string;
  triggerEl: HTMLButtonElement;
}

interface ReadReceiptPopoverState {
  target: ReadReceiptPopoverTarget | null;
  toggle: (params: OpenReadReceiptPopoverParams) => void;
  close: () => void;
  closeForView: (viewKey: string) => void;
}

export const useReadReceiptPopoverStore = create<ReadReceiptPopoverState>((set) => ({
  target: null,

  toggle: (params) => {
    const view = makeTimelineView(params.clientId, params.roomId, params.threadRootId);
    const viewKey = timelineViewKey(view);
    set((state) => {
      if (
        state.target
        && state.target.viewKey === viewKey
        && state.target.remoteEventId === params.remoteEventId
      ) {
        return { target: null };
      }
      return {
        target: {
          ...params,
          view,
          viewKey,
        },
      };
    });
  },

  close: () => {
    set((state) => (state.target === null ? state : { target: null }));
  },

  closeForView: (viewKey) => {
    set((state) => (state.target?.viewKey === viewKey ? { target: null } : state));
  },
}));
