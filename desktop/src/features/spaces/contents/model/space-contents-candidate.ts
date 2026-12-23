import type { RoomSummary, SpaceSummary } from "@/core/types";

export type SpaceContentsCandidate =
  | { kind: "room"; value: RoomSummary }
  | { kind: "space"; value: SpaceSummary };

export function spaceContentsCandidateId(
  candidate: SpaceContentsCandidate,
): string {
  return candidate.kind === "space"
    ? candidate.value.space_id
    : candidate.value.room_id;
}

export function spaceContentsCandidateMatches(
  candidate: SpaceContentsCandidate,
  query: string,
): boolean {
  if (!query) return true;
  return [
    candidate.value.display_name,
    candidate.value.topic,
    spaceContentsCandidateId(candidate),
  ]
    .filter(Boolean)
    .join("\n")
    .toLocaleLowerCase()
    .includes(query);
}
