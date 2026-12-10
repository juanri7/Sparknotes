/**
 * main.html entry — the full app shell. Router/heavy deps allowed here only.
 *
 * This entry owns every Tauri primitive (AD-5): the typed IPC client and
 * the `note.changed` event subscription. `@neutron/ui-main` stays
 * host-agnostic and receives it all through `MainHost` — the same
 * injection pattern as the capture entry (`capture.tsx`).
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  getPlatform,
  parseEventLite,
  toEventChannel,
} from "@neutron/contracts/lite";
import type { MainHost, UpdateEvent } from "@neutron/ui-main";
import { MainRootV2 } from "@neutron/ui-main/shell";
import { ipc } from "./ipc.js";

let devContracts: Promise<typeof import("@neutron/contracts")> | undefined;

/** Shared Tauri event-listener helper for the MainHost subscriptions. */
function onHostEvent(
  name: string,
  handler: (payload: never) => void,
): () => void {
  let unlisten: (() => void) | undefined;
  let cancelled = false;
  listen(toEventChannel(name), (event) => {
    if (import.meta.env.DEV) {
      devContracts ??= import("@neutron/contracts");
      void devContracts.then(
        ({ parseEvent }) => {
          if (cancelled) return;
          try {
            const parsed = parseEvent(event.payload);
            if (parsed.name === name) {
              handler(parsed.payload as never);
            }
          } catch {
            // Malformed host event: drop it rather than poison the view.
          }
        },
        () => {
          // Dev contracts failed to load: drop unverified event.
        },
      );
      return;
    }
    try {
      const parsed = parseEventLite(event.payload);
      if (parsed.name === name) {
        handler(parsed.payload as never);
      }
    } catch {
      // Malformed host event: drop it rather than poison the view.
    }
  }).then(
    (stop) => {
      if (cancelled) stop();
      else unlisten = stop;
    },
    (err: unknown) => {
      console.error(`listen ${name} failed`, err);
    },
  );
  return () => {
    cancelled = true;
    unlisten?.();
  };
}

const host: MainHost = {
  invoke: (command, request) => ipc.invokeCommand(command, request),
  onNoteChanged: (handler) => onHostEvent("note.changed", handler),
  onUpdateEvent: (handler) => {
    return subscribeUpdateEvents((event) => {
      handler(event);
    });
  },
};

const rootEl = document.getElementById("root");

/**
 * Task 17 (CAP-18): multiplex the four updater events onto the single
 * `MainHost.onUpdateEvent` subscription. Returns an unsubscribe function.
 */
function subscribeUpdateEvents(
  handler: (event: UpdateEvent) => void,
): () => void {
  const names = [
    "update.available",
    "update.progress",
    "update.ready",
    "update.applied",
  ] as const;
  const stops = names.map((name) =>
    onHostEvent(name, (payload) => {
      handler({ name, payload });
    }),
  );
  return () => {
    for (const stop of stops) stop();
  };
}
if (!rootEl) throw new Error("missing #root");
const root = createRoot(rootEl);

void getPlatform(ipc)
  .then((platform) => {
    root.render(
      <StrictMode>
        <MainRootV2
          host={{
            ...host,
            platform,
            onSettingsChanged: (handler) =>
              onHostEvent("settings.changed", handler),
            onCaptureSummoned: (handler) =>
              onHostEvent("capture.summoned", handler),
            onMainToggled: (handler) => onHostEvent("main.toggled", handler),
            onHotkeyStatus: (handler) => onHostEvent("hotkey.status", handler),
            // Mod+W: closing the main window leaves the app in the tray (FR-27).
            closeWindow: () => {
              void getCurrentWindow().hide();
            },
          }}
        />
      </StrictMode>,
    );
  })
  .catch((err: unknown) => {
    console.error("main window failed to start", err);
    root.render(
      <p role="alert">
        Spark couldn&apos;t start. Your notes are still on this computer.
      </p>,
    );
  });
