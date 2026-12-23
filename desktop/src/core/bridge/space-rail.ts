import { onCoreEvent } from "./events";
import { getSpaceRailSnapshot } from "./spaces";
import type { SpaceRailBadgeSnapshot, SpaceRailSnapshot } from "../types";

function mergeFull(left: SpaceRailSnapshot, right: SpaceRailSnapshot): SpaceRailSnapshot {
  if (left.generation !== right.generation) return left.generation > right.generation ? left : right;
  const groups = left.revision >= right.revision ? left : right;
  const counts = left.badge_snapshot.revision >= right.badge_snapshot.revision ? left.badge_snapshot : right.badge_snapshot;
  return counts.revision === groups.badge_snapshot.revision ? groups : { ...groups, badge_snapshot: counts };
}

/** Attach to one runtime. Full native replays cover event loss and reconnects. */
export function subscribeSpaceRail(
  clientId: string,
  legacyOrder: string[],
  receive: (snapshot: SpaceRailSnapshot | null) => void,
): () => void {
  let closed = false;
  let removed = false;
  let attachment = 0;
  let attaching = false;
  let generationFloor = 0;
  let current: SpaceRailSnapshot | null = null;
  let pending: SpaceRailSnapshot | null = null;
  let badges: SpaceRailBadgeSnapshot | null = null;

  function publish(snapshot: SpaceRailSnapshot) {
    if (snapshot.generation < generationFloor) return;
    let next = current ? mergeFull(current, snapshot) : snapshot;
    if (badges?.generation === next.generation && badges.revision > next.badge_snapshot.revision) {
      next = { ...next, badge_snapshot: badges };
    }
    generationFloor = next.generation;
    if (next !== current) {
      current = next;
      receive(next);
    }
  }

  function attach() {
    const request = ++attachment;
    attaching = true;
    void getSpaceRailSnapshot(clientId, legacyOrder).then((snapshot) => {
      if (closed || removed || request !== attachment || snapshot.client_id !== clientId) return;
      attaching = false;
      const newest = pending ? mergeFull(pending, snapshot) : snapshot;
      publish(newest);
      pending = null;
    }).catch(() => {
      // ClientAdded attaches a restored session. A native full replay can
      // also establish this subscription after a transient transport failure.
      if (request === attachment && !closed && !removed) {
        attaching = false;
        if (pending) publish(pending);
      }
    });
  }

  const off = onCoreEvent((event) => {
    if (closed) return;
    if (event.domain === "ClientRemoved" && event.payload.client_id === clientId) {
      removed = true;
      attachment += 1;
      generationFloor = Math.max(generationFloor, current?.generation ?? 0, pending?.generation ?? 0) + 1;
      pending = null;
      badges = null;
      current = null;
      receive(null);
    } else if (event.domain === "ClientAdded" && event.payload.client_id === clientId) {
      removed = false;
      attach();
    } else if (!removed && event.domain === "SpaceRailUpdated") {
      const next = event.payload;
      if (next.client_id !== clientId || next.generation < generationFloor) return;
      if (current || !attaching) publish(next);
      else pending = pending ? mergeFull(pending, next) : next;
    } else if (!removed && event.domain === "SpaceRailBadgesUpdated") {
      const next = event.payload;
      if (next.client_id !== clientId || next.generation < generationFloor) return;
      if (!badges || next.generation > badges.generation
        || (next.generation === badges.generation && next.revision > badges.revision)) badges = next;
      if (current?.generation === next.generation) publish(current);
    }
  });
  attach();
  return () => { closed = true; off(); };
}
