import type {
  BundledLicenseCategory,
  BundledLicenseDocument,
  BundledLicenseEntry,
} from "../../../electron/bundled-licenses-types";
import { getElectronApi } from "./electron-api";

export type {
  BundledLicenseCategory,
  BundledLicenseDocument,
  BundledLicenseEntry,
};

export type BundledLicenseListResult =
  | { status: "ready"; entries: BundledLicenseEntry[] }
  | { status: "unavailable" }
  | { status: "error"; message: string };

export type BundledLicenseReadResult =
  | { status: "ready"; document: BundledLicenseDocument }
  | { status: "unavailable" }
  | { status: "error"; message: string };

export async function listBundledLicenses(): Promise<BundledLicenseListResult> {
  const api = getElectronApi();
  if (!api?.listBundledLicenses) {
    return { status: "unavailable" };
  }
  try {
    const entries = await api.listBundledLicenses();
    return { status: "ready", entries };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function readBundledLicense(id: string): Promise<BundledLicenseReadResult> {
  const api = getElectronApi();
  if (!api?.readBundledLicense) {
    return { status: "unavailable" };
  }
  try {
    const document = await api.readBundledLicense(id);
    return { status: "ready", document };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
