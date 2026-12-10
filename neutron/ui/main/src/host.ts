/**
 * @neutron/ui-main host interface (task 11).
 *
 * The main-window view is host-agnostic: it never touches Tauri (or any
 * platform API) directly. The entry (`neutron/ui/src/main.tsx`) implements
 * this interface against the real Tauri runtime; tests inject fakes.
 */
import type {
  CommandName,
  CommandRequest,
  CommandValue,
  EventPayload,
  PlatformInfo,
} from "@neutron/contracts";

/** Payload of the `note.changed` event (created/updated/deleted). */
export type NoteChanged = EventPayload<"note.changed">;

/** Payload of the `settings.changed` event (the settings rev moved). */
export type SettingsChanged = EventPayload<"settings.changed">;

/** Payload of the `capture.summoned` event (H19): which path opened the capture window. */
export type CaptureSummoned = EventPayload<"capture.summoned">;
/** Payload of the `main.toggled` event: Open Spark showed (or hid) this window. */
export type MainToggled = EventPayload<"main.toggled">;
/**
 * Payload of the `hotkey.status` event: the bindings now registered, and any
 * that couldn't be (a startup registration refused by another app or the OS).
 */
export type HotkeyStatus = EventPayload<"hotkey.status">;

/**
 * Signed-feed updater events (task 17, CAP-18). One multiplexed
 * subscription — the banner needs all four, and a single method keeps the
 * host fakes small.
 */
export type UpdateEvent =
  | { name: "update.available"; payload: EventPayload<"update.available"> }
  | { name: "update.progress"; payload: EventPayload<"update.progress"> }
  | { name: "update.ready"; payload: EventPayload<"update.ready"> }
  | { name: "update.applied"; payload: EventPayload<"update.applied"> };

export interface MainHost {
  /**
   * Typed command invocation (AD-4). Rejects with `CommandError` when the
   * host returns `{ ok: false, error }`.
   */
  invoke<K extends CommandName>(
    command: K,
    request: CommandRequest<K>,
  ): Promise<CommandValue<K>>;
  /**
   * Subscribe to `note.changed` host events. The view re-reads affected
   * notes through the view cache (FR-10). Returns an unsubscribe function.
   */
  onNoteChanged(handler: (payload: NoteChanged) => void): () => void;
  /**
   * Subscribe to the signed-feed updater events (task 17, CAP-18):
   * `update.available` / `update.progress` / `update.ready` /
   * `update.applied`. The update banner drives its state from these (plus
   * an initial `update.status` poll).
   */
  onUpdateEvent(handler: (event: UpdateEvent) => void): () => void;
}

/**
 * What the rebuilt shell (`MainRootV2`) needs on top of `MainHost`: the
 * settings subscription (appearance re-reads on it) and the platform object
 * (AD-13), resolved by the entry before it mounts so keycaps never flash the
 * wrong modifier glyph.
 */
export interface ShellHost extends MainHost {
  onSettingsChanged(handler: (payload: SettingsChanged) => void): () => void;
  /**
   * Subscribe to `capture.summoned` (H19). The first-run hotkey check watches
   * for `source: "hotkey"`, so it reports what the real shortcut did and
   * nothing it didn't observe.
   */
  onCaptureSummoned(handler: (payload: CaptureSummoned) => void): () => void;
  /**
   * Subscribe to `main.toggled`: the Open Spark hotkey showed this window
   * (`visible: true`, the shell goes to the Inbox) or hid it. Onboarding and
   * Settings take either as proof the key works.
   */
  onMainToggled(handler: (payload: MainToggled) => void): () => void;
  /**
   * Subscribe to `hotkey.status`. Settings → Shortcuts shows it live: a
   * binding the OS refused is reported there, never silently.
   */
  onHotkeyStatus(handler: (payload: HotkeyStatus) => void): () => void;
  /**
   * `Mod+W`: close the main window to the tray (FR-27). The entry owns the
   * window handle; absent where there is no window to close (the tests).
   */
  closeWindow?: () => void;
  platform: PlatformInfo;
}
