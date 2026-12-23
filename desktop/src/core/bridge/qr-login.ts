import { commands } from "@/generated/bindings";
import { unwrap } from "./common";

export async function beginQrLogin(rendezvousUrl: string) {
  return unwrap(await commands.beginQrLogin(rendezvousUrl));
}

export async function qrLoginStatus(attemptId: string) {
  return unwrap(await commands.qrLoginStatus(attemptId));
}

export async function continueQrLogin(attemptId: string) {
  return unwrap(await commands.continueQrLogin(attemptId));
}

export async function submitQrLoginCode(attemptId: string, code: number): Promise<void> {
  unwrap(await commands.submitQrLoginCode(attemptId, code));
}

export async function cancelQrLogin(attemptId: string): Promise<void> {
  unwrap(await commands.cancelQrLogin(attemptId));
}

export async function listQrLogins() {
  return unwrap(await commands.listQrLogins());
}

export async function releaseQrLogin(attemptId: string): Promise<void> {
  unwrap(await commands.releaseQrLogin(attemptId));
}
