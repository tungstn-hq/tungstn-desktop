const declinedMembershipCallKeys = new Set<string>();

function membershipCallKey(clientId: string, roomId: string, callerId: string): string {
  return `${clientId}:${roomId}:${callerId}`;
}

export function suppressMembershipCall(clientId: string, roomId: string, callerId: string): void {
  declinedMembershipCallKeys.add(membershipCallKey(clientId, roomId, callerId));
}

export function isMembershipCallSuppressed(clientId: string, roomId: string, callerId: string): boolean {
  return declinedMembershipCallKeys.has(membershipCallKey(clientId, roomId, callerId));
}

export function clearMembershipCallSuppressionsForRoom(clientId: string, roomId: string): void {
  const prefix = `${clientId}:${roomId}:`;
  for (const key of declinedMembershipCallKeys) {
    if (key.startsWith(prefix)) {
      declinedMembershipCallKeys.delete(key);
    }
  }
}

export function resetMembershipCallSuppressions(): void {
  declinedMembershipCallKeys.clear();
}
