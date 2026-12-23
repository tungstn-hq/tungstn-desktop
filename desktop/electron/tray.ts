import { Menu, nativeTheme, Tray } from "electron";
import path from "path";

interface TrayServiceOptions {
  desktopRoot: string;
  isDev: boolean;
  onQuitRequested: () => void;
  showMainWindow: () => void;
}

export class TrayService {
  private readonly desktopRoot: string;
  private readonly isDev: boolean;
  private readonly onQuitRequested: () => void;
  private readonly showMainWindow: () => void;
  private tray: Tray | null = null;
  private readonly handleNativeThemeUpdated = (): void => {
    if (process.platform !== "linux") return;
    this.tray?.setImage(this.getLinuxIconPath());
  };

  constructor(options: TrayServiceOptions) {
    this.desktopRoot = options.desktopRoot;
    this.isDev = options.isDev;
    this.onQuitRequested = options.onQuitRequested;
    this.showMainWindow = options.showMainWindow;
  }

  create(): void {
    if (process.platform === "darwin") return;
    if (this.tray) return;

    this.tray = new Tray(this.getIconPath());
    this.tray.setToolTip("Tungstn");
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: "Open Tungstn",
          click: this.showMainWindow,
        },
        { type: "separator" },
        {
          label: "Quit",
          click: this.onQuitRequested,
        },
      ]),
    );
    this.tray.on("click", this.showMainWindow);
    if (process.platform === "linux") {
      nativeTheme.on("updated", this.handleNativeThemeUpdated);
    }
  }

  destroy(): void {
    if (process.platform === "linux") {
      nativeTheme.off("updated", this.handleNativeThemeUpdated);
    }
    this.tray?.destroy();
    this.tray = null;
  }

  private getIconPath(): string {
    if (process.platform === "win32") {
      return this.isDev
        ? path.join(this.desktopRoot, "assets/icons/icon.ico")
        : path.join(process.resourcesPath, "icons", "icon.ico");
    }

    return this.getLinuxIconPath();
  }

  private getLinuxIconPath(): string {
    const iconFilename = nativeTheme.shouldUseDarkColors
      ? "linux-tray-icon-light.png"
      : "linux-tray-icon-dark.png";
    return this.isDev
      ? path.join(this.desktopRoot, "assets/icons", iconFilename)
      : path.join(process.resourcesPath, "icons", iconFilename);
  }
}
