import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/index.css";
import { WindowsScreenSharePickerApp } from "./windows-screen-share-picker-app";

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <WindowsScreenSharePickerApp />
    </StrictMode>,
  );
}
