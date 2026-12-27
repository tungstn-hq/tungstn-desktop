import { PICKER_DEV_CSP, PICKER_PRODUCTION_CSP } from "./electron/picker-csp";
import { rendererCsp } from "./electron/renderer-csp";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "path";

interface PackageInfo {
  version?: string;
  license?: string;
}

function browserVendorChunk(id: string): string | null {
  const moduleId = id.replaceAll("\\", "/");

  if (!moduleId.includes("node_modules")) {
    return null;
  }

  if (moduleId.includes("/@zxcvbn-ts/language-en/") && moduleId.includes("lastnames")) {
    return "vendor-password-lastnames";
  }

  if (moduleId.includes("/@zxcvbn-ts/language-en/")) {
    return "vendor-password-english";
  }

  if (moduleId.includes("/@zxcvbn-ts/language-common/")) {
    return "vendor-password-common";
  }

  if (moduleId.includes("/@zxcvbn-ts/core/")) {
    return "vendor-password-core";
  }

  if (moduleId.includes("/highlight.js/")) {
    return "vendor-highlight";
  }

  if (
    moduleId.includes("/livekit-client/") ||
    moduleId.includes("/@livekit/")
  ) {
    return "vendor-livekit";
  }

  if (
    moduleId.includes("/@emoji-mart/") ||
    moduleId.includes("/emoji-mart/")
  ) {
    return "vendor-emoji";
  }

  if (
    moduleId.includes("/lucide-react/") ||
    moduleId.includes("/clsx/") ||
    moduleId.includes("/tailwind-merge/") ||
    moduleId.includes("/class-variance-authority/") ||
    moduleId.includes("/@radix-ui/react-slot/") ||
    moduleId.includes("/@radix-ui/react-compose-refs/")
  ) {
    return "vendor-ui";
  }

  if (moduleId.includes("/radix-ui/") || moduleId.includes("/@radix-ui/")) {
    return "vendor-radix";
  }

  if (
    moduleId.includes("/react/") ||
    moduleId.includes("/react-dom/") ||
    moduleId.includes("/scheduler/")
  ) {
    return "vendor-react";
  }

  return "vendor";
}

const packageInfo = JSON.parse(
  readFileSync(path.resolve(__dirname, "package.json"), "utf8"),
) as PackageInfo;

function readGitCommit(): string {
  const override =
    process.env.TUNGSTN_GIT_COMMIT ??
    process.env.GITHUB_SHA ??
    process.env.COMMIT_SHA;
  if (override?.trim()) return override.trim().slice(0, 12);

  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: path.resolve(__dirname, ".."),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

const appCommit = readGitCommit();

export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss(), {
    name: "renderer-content-security-policy",
    transformIndexHtml(html) {
      const rendererPolicy = command === "serve"
        ? rendererCsp.replace("connect-src 'self'", "connect-src 'self' ws://localhost:5173")
        : rendererCsp;
      const pickerPolicy = command === "serve"
        ? PICKER_DEV_CSP
        : PICKER_PRODUCTION_CSP;
      return html
        .replace("__RENDERER_CSP__", rendererPolicy)
        .replace("__PICKER_CSP__", pickerPolicy);
    },
  }],
  define: {
    __TUNGSTN_APP_VERSION__: JSON.stringify(packageInfo.version ?? "0.0.0"),
    __TUNGSTN_APP_LICENSE__: JSON.stringify(packageInfo.license ?? "Unknown"),
    __TUNGSTN_APP_COMMIT__: JSON.stringify(appCommit),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    watch: {
      ignored: ["**/crates/**", "**/electron-dist/**"],
    },
  },
  // Relative base so asset paths work under file:// in packaged Electron builds.
  // Without this, Vite emits /assets/... (absolute) which the OS resolves from
  // the filesystem root — not from dist/ — causing a white screen on launch.
  base: "./",
  build: {
    target: "chrome120",
    minify: "oxc",
    sourcemap: false,
    // The full zxcvbn English surname corpus is an intentional on-demand
    // data chunk. All eagerly loaded chunks remain below the default limit.
    chunkSizeWarningLimit: 900,
    rolldownOptions: {
      input: {
        main: path.resolve(__dirname, "index.html"),
        screenSharePicker: path.resolve(__dirname, "screen-share-picker.html"),
      },
      output: {
        codeSplitting: {
          minSize: 20_000,
          groups: [
            {
              name: "vendor-react",
              test: /[\\/]node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(?:react|react-dom|scheduler)[\\/]/,
              minSize: 0,
              priority: 20,
            },
            {
              name: "vendor-ui",
              test: /[\\/]node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(?:lucide-react|clsx|tailwind-merge|class-variance-authority|@radix-ui[\\/]react-slot|@radix-ui[\\/]react-compose-refs)[\\/]/,
              minSize: 0,
              priority: 15,
            },
            {
              name: browserVendorChunk,
              test: /node_modules/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
}));
