// This document is a same-origin React portal owned by the dashboard. It has no
// dashboard preload privileges. Report only its content height and hit testing.
import { ipcRenderer } from "electron";
import { focusVoiceCardInDocument } from "../shared/voice-focus-runtime.ts";

ipcRenderer.on("voice:anchor", (_event, right: number) => {
  document.documentElement.style.setProperty("--voice-anchor-right", right + "px");
});

ipcRenderer.on("voice:available-height", (_event, height: number) => {
  document.documentElement.style.setProperty("--voice-available-height", height + "px");
});

ipcRenderer.on("voice:focus-control", (_event, cardId?: string) => {
  focusVoiceCardInDocument(document, typeof cardId === "string" ? cardId : undefined);
});

window.addEventListener("DOMContentLoaded", () => {
  const root = document.getElementById("root")!;
  // Both panels in the tray history take clicks. Only the transparent gaps pass them through.
  const historyPanels = ".rh-pop,.held-pop";
  const layout = () => ipcRenderer.send("voice:layout", root.querySelector(".voice-standalone") ? root.getBoundingClientRect().height : 0,
    !!root.querySelector(historyPanels));
  new ResizeObserver(layout).observe(root);
  new MutationObserver(layout).observe(root, { childList: true });
  let inside = false;
  const pointer = (next: boolean) => {
    if (next === inside) return;
    inside = next;
    ipcRenderer.send("voice:pointer", inside);
  };
  const hitTest = (x: number, y: number) => pointer(!!document.elementFromPoint(x, y)?.closest(`.voice-card,.vc-switch,${historyPanels}`));
  ipcRenderer.on("voice:hit-test", (_event, x: number, y: number) => hitTest(x, y));
  document.addEventListener("mousemove", e => hitTest(e.clientX, e.clientY));
  document.addEventListener("mouseleave", () => pointer(false));
});
