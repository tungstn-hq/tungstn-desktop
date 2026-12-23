export type BundledLicenseCategory =
  | "tungstn"
  | "third-party"
  | "native-media"
  | "audio"
  | "url-tracking"
  | "fonts"
  | "npm"
  | "cargo"
  | "runtime";

export interface BundledLicenseEntry {
  id: string;
  title: string;
  category: BundledLicenseCategory;
  license: string;
  path: string;
  summary: string;
  available: boolean;
  version?: string;
  direct?: boolean;
  repository?: string;
}

export interface BundledLicenseDocument {
  id: string;
  title: string;
  category: BundledLicenseCategory;
  license: string;
  path: string;
  summary: string;
  content: string;
  truncated?: boolean;
  version?: string;
  direct?: boolean;
  repository?: string;
}
