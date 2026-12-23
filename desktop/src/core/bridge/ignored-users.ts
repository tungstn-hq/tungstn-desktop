import { commands } from "../../generated/bindings";
import type { IgnoredUsersState } from "../types";
import { unwrap } from "./common";

export async function getIgnoredUsers(clientId: string): Promise<IgnoredUsersState> {
  return unwrap(await commands.getIgnoredUsers(clientId));
}

export async function ignoreUser(
  clientId: string,
  userId: string,
): Promise<IgnoredUsersState> {
  return unwrap(await commands.ignoreUser(clientId, userId));
}

export async function unignoreUser(
  clientId: string,
  userId: string,
): Promise<IgnoredUsersState> {
  return unwrap(await commands.unignoreUser(clientId, userId));
}

export async function isUserIgnored(
  clientId: string,
  userId: string,
): Promise<boolean> {
  return unwrap(await commands.isUserIgnored(clientId, userId));
}
