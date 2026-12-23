/** Returns true for Matrix user IDs like @user:server.com */
export function isValidMatrixUserId(input: string): boolean {
  return /^@[^:@\s]+:[^:\s]+\.[^:\s]+$/.test(input);
}
