import { commands } from "../../generated/bindings";
import type { ClientSyncStatus } from "../types";
import { unwrap } from "./common";

export async function getClientSyncStatus(
  clientId: string,
): Promise<ClientSyncStatus> {
  return unwrap(await commands.getClientSyncStatus(clientId));
}
