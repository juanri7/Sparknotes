/**
 * S14, Settings → General (CAP-13, CAP-18, FR-6, FR-30, FR-42; EXPERIENCE.md
 * Settings nav). Three things, each applied the moment it changes:
 *
 * - Launch at login: the OS is the source of truth (`autostart.status` reads
 *   it, `autostart.set` changes it). Off until chosen; when on, Neutron starts
 *   to the tray with no window and no focus steal.
 * - Motion: Match system (default) or Reduced, in settings `motion`, which
 *   `MainRootV2` puts on <html> as `data-motion`.
 * - Updates: the status, a quiet check, and the consent to restart. Readiness
 *   shows here and in the tray menu, never as a banner (`useUpdate`).
 */
import { useCallback, useEffect, useState } from "react";
import type { Settings } from "@neutron/contracts";
import type { ShellHost } from "../host.js";
import type { ResolvedAppearance, SettingsPatch } from "./appearance.js";
import { Banner, Keycap, hotkeyLabel } from "./chrome.js";
import { RadioGroup } from "./controls.js";
import { ageLabel } from "./format.js";
import { Section, Switch } from "./pane.js";
import { useUpdate, type UseUpdate } from "./useUpdate.js";

function LaunchAtLogin({
  host,
  settings,
}: {
  host: ShellHost;
  settings: Settings | null;
}): React.JSX.Element {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    host.invoke("autostart.status", {}).then(
      (s) => {
        if (!cancelled) setEnabled(s.enabled);
      },
      (e: unknown) => {
        if (!cancelled) {
          setProblem(e instanceof Error ? e.message : String(e));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [host]);

  const toggle = useCallback(
    (next: boolean) => {
      setBusy(true);
      setProblem(null);
      host.invoke("autostart.set", { enabled: next }).then(
        (s) => {
          setEnabled(s.enabled);
          setBusy(false);
        },
        (e: unknown) => {
          setProblem(e instanceof Error ? e.message : String(e));
          setBusy(false);
        },
      );
    },
    [host],
  );

  // One keycap per key of the chord.
  const hotkey = hotkeyLabel(
    settings?.hotkeys.find((b) => b.action === "capture.quick")?.keys ?? "F2",
    host.platform,
  ).split(" ");

  return (
    <Section id="general-startup" title="Startup">
      <ul className="pane-rows">
        <li className="pane-row">
          <div className="pane-row-main">
            <span className="pane-label" id="general-login">
              Launch at login
            </span>
            <p className="pane-desc">
              Spark starts quietly in your {host.platform.trayName}, with no
              window and no focus stolen until you press{" "}
              <Keycap keys={hotkey} />.
            </p>
          </div>
          <Switch
            label="Launch at login"
            checked={enabled ?? false}
            disabled={enabled === null || busy}
            onChange={toggle}
          />
        </li>
      </ul>
      {problem && (
        <Banner
          alert
          label="Couldn't change launch at login."
          cause="Nothing changed. Try the switch again."
          detail={problem}
          action={{
            label: "Dismiss",
            run: () => {
              setProblem(null);
            },
          }}
        />
      )}
    </Section>
  );
}

function MotionSection({
  appearance,
  update,
}: {
  appearance: ResolvedAppearance;
  update: (patch: SettingsPatch) => void;
}): React.JSX.Element {
  return (
    <Section
      id="general-motion"
      title="Motion"
      help="Reduced swaps movement for a quick fade. Match system follows your operating system setting."
    >
      <RadioGroup
        label="Motion"
        className="shell-segmented shell-segmented-motion"
        optionClassName="shell-segment"
        value={appearance.motion}
        options={[
          {
            value: "system",
            label: "Match system",
            content: <strong>Match system</strong>,
          },
          {
            value: "reduced",
            label: "Reduced",
            content: <strong>Reduced</strong>,
          },
        ]}
        onChange={(motion) => {
          update({ motion });
        }}
      />
    </Section>
  );
}

/** Actions' click and chime. On unless it has been turned off. */
function SoundsSection({
  settings,
  update,
}: {
  settings: Settings | null;
  update: (patch: SettingsPatch) => void;
}): React.JSX.Element {
  return (
    <Section
      id="general-sounds"
      title="Sounds"
      help="A click and a chime when you check off an action."
    >
      <Switch
        label="Sounds"
        checked={settings?.sounds !== false}
        onChange={(sounds) => {
          update({ sounds });
        }}
      />
    </Section>
  );
}

/** What the updater is doing, in the words of EXPERIENCE.md State Patterns. */
function updateLine(u: UseUpdate): { line: string; detail?: string } {
  const s = u.status;
  if (!s) return { line: "Spark checks quietly in the background." };
  const busyNow = s.busyLeaseCount > 0;
  switch (s.state) {
    case "checking":
      return { line: "Checking…" };
    case "available":
      return {
        line: s.latestVersion
          ? `Spark ${s.latestVersion} is available.`
          : "An update is available.",
      };
    case "downloading":
      return { line: `Downloading Spark ${s.latestVersion ?? ""}…` };
    case "staged":
      return {
        line: "Update ready. Restart when you like.",
        detail: busyNow
          ? "Spark is busy with a capture. Restart waits until it's free."
          : `Spark ${s.stagedVersion ?? ""} will replace ${s.currentVersion}.`,
      };
    case "applying":
      return { line: "Restarting…" };
    case "failed":
      return {
        line: `Update didn't install. You're still on ${s.currentVersion}.`,
        ...(s.error && { detail: s.error }),
      };
    case "idle":
      return {
        line: s.lastCheckAt
          ? `Up to date. Last checked ${ageLabel(s.lastCheckAt)}.`
          : "Spark checks quietly in the background.",
      };
  }
}

function UpdatesSection({
  host,
  flushEditor,
  updateState,
}: {
  host: ShellHost;
  flushEditor: () => Promise<void>;
  updateState?: UseUpdate;
}): React.JSX.Element {
  const u = useUpdate(
    host,
    flushEditor,
    updateState ? { lifted: updateState } : undefined,
  );
  const s = u.status;
  const { line, detail } = updateLine(u);
  const state = s?.state ?? "idle";
  const working = state === "downloading" || state === "applying";
  return (
    <Section
      id="general-updates"
      title="Updates"
      help="Updates are checked quietly and verified before they're installed. Nothing restarts until you say so."
    >
      <ul className="pane-rows">
        <li className="pane-row">
          <div className="pane-row-main">
            <span className="pane-label">
              Spark{" "}
              <span className="pane-mono">
                {s?.currentVersion ?? host.platform.appVersion}
              </span>
            </span>
            <p className="pane-desc" role="status">
              {line}
            </p>
            {state === "downloading" && (
              <progress
                className="pane-bar"
                aria-label="Download progress"
                max={1}
                {...(u.progress !== null && { value: u.progress })}
              />
            )}
            {detail && state !== "failed" && (
              <p className="pane-desc">{detail}</p>
            )}
            {detail && state === "failed" && (
              <details className="pane-details">
                <summary>Details</summary>
                <code>{detail}</code>
              </details>
            )}
          </div>
          <div className="pane-actions">
            {state === "available" && (
              <>
                <button
                  type="button"
                  className="shell-link"
                  disabled={u.busy}
                  onClick={() => void u.later()}
                >
                  Later
                </button>
                <button
                  type="button"
                  className="shell-button-primary"
                  disabled={u.busy}
                  onClick={() => void u.download()}
                >
                  Download
                </button>
              </>
            )}
            {state === "staged" && (
              <button
                type="button"
                className="shell-button-primary"
                disabled={u.busy}
                onClick={() => void u.restart()}
              >
                Restart now
              </button>
            )}
            {state === "failed" && (
              <button
                type="button"
                className="shell-link"
                disabled={u.busy}
                onClick={() => void u.download()}
              >
                Retry
              </button>
            )}
            {!working && state !== "available" && state !== "staged" && (
              <button
                type="button"
                className="shell-link"
                disabled={u.busy || state === "checking"}
                onClick={() => void u.check()}
              >
                Check for updates
              </button>
            )}
          </div>
        </li>
      </ul>
      {u.note && (
        <p className="pane-note" role="status">
          {u.note}{" "}
          {u.unhealthy && (
            <button
              type="button"
              className="shell-link"
              disabled={u.busy}
              onClick={() => void u.rollback()}
            >
              Roll back
            </button>
          )}
        </p>
      )}
    </Section>
  );
}

export function GeneralPane({
  host,
  settings,
  appearance,
  update,
  flushEditor,
  updateState,
  onReplayOnboarding,
}: {
  host: ShellHost;
  settings: Settings | null;
  appearance: ResolvedAppearance;
  update: (patch: SettingsPatch) => void;
  /** Saves what is typed in the editor, before a restart. */
  flushEditor: () => Promise<void>;
  /** Lifted updater state owned by the shell so startup events are never dropped. */
  updateState?: UseUpdate;
  /** Walks through first run again (testing and UAT). */
  onReplayOnboarding?: () => void;
}): React.JSX.Element {
  return (
    <div className="pane">
      <LaunchAtLogin host={host} settings={settings} />
      <MotionSection appearance={appearance} update={update} />
      <SoundsSection settings={settings} update={update} />
      <UpdatesSection
        host={host}
        flushEditor={flushEditor}
        {...(updateState && { updateState })}
      />
      {onReplayOnboarding && (
        <Section
          id="general-onboarding"
          title="Onboarding"
          help="Walk through the first-run screens again. Your notes stay as they are, and anything you choose applies."
        >
          <button
            type="button"
            className="shell-link"
            onClick={onReplayOnboarding}
          >
            Show onboarding again
          </button>
        </Section>
      )}
    </div>
  );
}
