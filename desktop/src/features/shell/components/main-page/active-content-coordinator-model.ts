export interface RoomPresentationIdentity {
    generation: number;
    roomId: string | null;
}

export function roomPresentationIsPending(
    requested: RoomPresentationIdentity,
    presented: RoomPresentationIdentity,
): boolean {
    return requested.roomId !== null
        && (
            presented.roomId !== requested.roomId
            || presented.generation !== requested.generation
        );
}
