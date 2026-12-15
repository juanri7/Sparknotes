/**
 * The settings frame (EXPERIENCE.md Navigation model, Settings nav): a nav of
 * six panes on the plinth and the pane beside it, replacing the list and the
 * reader in place. The rail stays and `Esc` returns (handled by the shell).
 *
 * Nav: `↑/↓` move, `Enter` or a click opens (a tab list with manual
 * activation). Every pane is in the Gallery: General (launch at login, motion,
 * updates), Appearance, Colors (the names of the note colors), Companion,
 * Shortcuts (HotkeySettings) and Data and storage (Recently deleted and
 * ExportView).
 */
import { memo } from "react";
import type { KeyboardEvent } from "react";
import type { HotkeyBinding, Settings } from "@neutron/contracts";
import type { HotkeyStatus, ShellHost } from "../host.js";
import { ExportView } from "../ExportView.js";
import { HotkeySettings } from "../HotkeySettings.js";
import { AppearancePane } from "./AppearancePane.js";
import { ColorsPane } from "./colors.js";
import { CompanionPane } from "./CompanionPane.js";
import type { ResolvedAppearance, SettingsPatch } from "./appearance.js";
import { GeneralPane } from "./GeneralPane.js";
import { RecentlyDeleted } from "./RecentlyDeleted.js";
import type { UseUpdate } from "./useUpdate.js";

export type SettingsPane =
  "general" | "appearance" | "colors" | "companion" | "shortcuts" | "data";

export const SETTINGS_PANES: readonly { id: SettingsPane; label: string }[] = [
  { id: "general", label: "General" },
  { id: "appearance", label: "Appearance" },
  { id: "colors", label: "Colors" },
  { id: "companion", label: "Companion" },
  { id: "shortcuts", label: "Shortcuts" },
  { id: "data", label: "Data and storage" },
];

export const SettingsFrame = memo(function SettingsFrame({
  host,
  settings,
  pane,
  onPane,
  appearance,
  update,
  flushEditor,
  onReplayOnboarding,
  onOpenCompanion,
  onNoteRestored,
  onNotePurged,
  hotkeyStatus,
  hotkeyHeard,
  onBindingsChanged,
  updateState,
}: {
  host: ShellHost;
  /** The settings document; null until the first read lands. */
  settings: Settings | null;
  pane: SettingsPane;
  onPane: (p: SettingsPane) => void;
  appearance: ResolvedAppearance;
  update: (patch: SettingsPatch) => void;
  /** Saves what is typed in the editor (the update restart flushes it first). */
  flushEditor: () => Promise<void>;
  /** Settings -> General: walk through first run again. */
  onReplayOnboarding?: () => void;
  /** Settings -> Companion: go to the Companion page. */
  onOpenCompanion: () => void;
  /** Notify the shell when a deleted note is restored from Recently Deleted. */
  onNoteRestored?: (id: string) => void;
  /** Notify the shell when a deleted note is purged (or `null` when trash is emptied). */
  onNotePurged?: (id: string | null) => void;
  /** Lifted live hotkey status from the shell. */
  hotkeyStatus?: HotkeyStatus | null;
  /** Lifted observed hotkey summon flag from the shell. */
  hotkeyHeard?: boolean;
  /** Notify the shell when hotkey bindings change so tab switches never revert. */
  onBindingsChanged?: (bindings: HotkeyBinding[]) => void;
  /** Lifted updater state from the shell so startup events are never dropped. */
  updateState?: UseUpdate;
}): React.JSX.Element {
  // ↑/↓ move focus between rows; Enter or Space (a button's click) opens one.
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const by = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (by === 0) return;
    const tabs = [
      ...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'),
    ];
    const i = tabs.findIndex((t) => t === document.activeElement);
    e.preventDefault();
    tabs[Math.min(tabs.length - 1, Math.max(0, i + by))]?.focus();
  };

  return (
    <div className="shell-settings">
      <div
        className="shell-settings-nav"
        role="tablist"
        aria-orientation="vertical"
        aria-label="Settings"
        onKeyDown={move}
      >
        {SETTINGS_PANES.map((p) => (
          <button
            key={p.id}
            id={`settings-tab-${p.id}`}
            type="button"
            role="tab"
            aria-selected={p.id === pane}
            aria-controls="settings-panel"
            tabIndex={p.id === pane ? 0 : -1}
            className="shell-settings-row"
            onClick={() => {
              onPane(p.id);
            }}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div
        id="settings-panel"
        role="tabpanel"
        aria-labelledby={`settings-tab-${pane}`}
        tabIndex={-1}
        className="shell-settings-pane"
      >
        {pane === "general" && (
          <GeneralPane
            host={host}
            settings={settings}
            appearance={appearance}
            update={update}
            flushEditor={flushEditor}
            {...(updateState && { updateState })}
            {...(onReplayOnboarding && { onReplayOnboarding })}
          />
        )}
        {pane === "appearance" && (
          <AppearancePane appearance={appearance} update={update} />
        )}
        {pane === "colors" && (
          <ColorsPane names={settings?.colorNames} update={update} />
        )}
        {pane === "companion" && (
          <CompanionPane
            host={host}
            prestige={settings?.prestige ?? 0}
            onOpen={onOpenCompanion}
          />
        )}
        {pane === "shortcuts" && (
          <HotkeySettings
            host={host}
            settings={settings}
            {...(hotkeyStatus !== undefined && { hotkeyStatus })}
            {...(hotkeyHeard !== undefined && { hotkeyHeard })}
            {...(onBindingsChanged && { onBindingsChanged })}
          />
        )}
        {pane === "data" && (
          <div className="pane">
            <RecentlyDeleted
              host={host}
              {...(onNoteRestored && { onRestored: onNoteRestored })}
              {...(onNotePurged && { onPurged: onNotePurged })}
            />
            <ExportView host={host} />
          </div>
        )}
      </div>
    </div>
  );
});
