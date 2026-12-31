import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { expect, it } from "vitest";
import { refreshDocumentIdentity } from "../src/main/agent-flow/selective-refresh-services";
it("trusted main document and canvas attachment generation fence wave authority across same-project reopen or navigation", () => {
  const url = "file:///qa/renderer/index.html";
  const frame = { url, detached: false, isDestroyed: () => false };
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
  });
  const w = Object.assign(new EventEmitter(), {
    webContents: wc,
    isDestroyed: () => false,
    isVisible: () => true,
  }) as unknown as BrowserWindow;
  let epoch = 1,
    active = true;
  const identity = refreshDocumentIdentity({
    attachmentEpoch: () => epoch,
    active: () => active,
    getWindow: () => w,
    trustedEntry: (s) => s === url,
  });
  const first = identity("p");
  expect(first).not.toBeNull();
  expect(identity("p")).toBe(first);
  epoch++;
  const next = identity("p");
  expect(next).not.toBe(first);
  wc.emit("did-start-navigation");
  const afterNav = identity("p");
  expect(afterNav).not.toBe(next);
  active = false;
  expect(identity("p")).toBeNull();
  active = true;
  expect(identity("p")).not.toBe(afterNav);
  frame.url = "https://untrusted.invalid";
  expect(identity("p")).toBeNull();
});
