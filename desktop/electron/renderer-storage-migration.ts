import { WebContentsView, type Session } from "electron";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { APP_DOCUMENT_URL } from "./security";
import { allowStorageMigrationNavigation } from "./window-navigation";

const STORAGE_MIGRATION_FILE = "storage-migration.html";

function isInsideAsar(targetPath: string): boolean {
  return /(?:^|[\\/])[^\\/]+\.asar(?:[\\/]|$)/i.test(targetPath);
}

// Both documents are bundled, inert and have no preload or IPC privileges.
// With GrantFileProtocolExtraPrivileges disabled, Chromium's file:// loader
// cannot read inside app.asar directly and treats file:// as an opaque origin
// that denies localStorage. Stage the verified bundled document into the
// private sessionData directory and read legacy file:// entries in a dedicated
// headless, navigation-locked reader view before writing to tungstn-app:// in
// a standard webSecurity: true view.
// Keep the source until the new origin has acknowledged all writes. Retrying a
// partial migration preserves any settings already saved on the new origin.
export async function migrateFileOriginStorage(session: Session, dist: string, sessionData: string): Promise<void> {
  const marker = path.join(sessionData, ".app-origin-storage-v1");
  if (existsSync(marker)) return;
  if (existsSync(path.join(sessionData, "Local Storage", "leveldb", "CURRENT"))) {
    const bundledFile = path.resolve(dist, STORAGE_MIGRATION_FILE);
    let migrationFile = bundledFile;
    let stagedFile: string | null = null;
    if (isInsideAsar(bundledFile)) {
      const html = await readFile(bundledFile);
      stagedFile = path.resolve(sessionData, `.storage-migration-${randomUUID()}.html`);
      await writeFile(stagedFile, html, { flag: "wx", mode: 0o600 });
      migrationFile = stagedFile;
    }

    let entries: Array<[string, string]> = [];
    try {
      const readerView = new WebContentsView({
        webPreferences: {
          session,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: false,
        },
      });
      const releaseReaderNav = allowStorageMigrationNavigation(readerView.webContents, migrationFile);
      try {
        await readerView.webContents.loadFile(migrationFile);
        entries = await readerView.webContents.executeJavaScript("Object.entries(localStorage)");
      } finally {
        releaseReaderNav();
        readerView.webContents.close();
      }
    } finally {
      if (stagedFile) {
        await rm(stagedFile, { force: true }).catch(() => {});
      }
    }

    if (entries.length) {
      const writerView = new WebContentsView({
        webPreferences: {
          session,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
        },
      });
      const releaseWriterNav = allowStorageMigrationNavigation(writerView.webContents, bundledFile);
      try {
        await writerView.webContents.loadURL(new URL(STORAGE_MIGRATION_FILE, APP_DOCUMENT_URL).href);
        await writerView.webContents.executeJavaScript(`for (const [key, value] of ${JSON.stringify(entries)}) {
          if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
        }`);
        session.flushStorageData();
      } finally {
        releaseWriterNav();
        writerView.webContents.close();
      }
    }
    // The file origin may also have stale keys from a previously retired account.
    await session.clearStorageData({ origin: "file://", storages: ["localstorage"] });
  }
  await writeFile(marker, "", { flag: "wx", mode: 0o600 });
}
