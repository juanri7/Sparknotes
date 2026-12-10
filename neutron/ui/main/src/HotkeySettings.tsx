/**
 * S11, Settings → Shortcuts (task 16, CAP-13; EXPERIENCE.md the hotkey recorder
 * and Hotkey & OS Integration).
 *
 * Rebind the capture hotkey, and set, change or turn off the optional Open
 * Spark hotkey (`app.toggle`), and see what the OS says. Every rebind goes through
 * `hotkey.rebind`, which test-registers the new accelerators atomically: on a
 * `hotkey_taken` conflict the inline banner says who holds the chord, focus
 * returns to the recorder and the old binding stays active (FR-28).
 *
 * The status is live, from `hotkey.status` (a binding the OS refused at
 * startup, or all clear), from `capture.summoned` (the real capture hotkey
 * was heard) and from `main.toggled` (the real Open Spark hotkey was heard). Nothing is claimed that wasn't observed: until one of those, the
 * line only says to press the key.
 *
 * Launch at login moved to Settings → General.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CommandError,
  type HotkeyBinding,
  type Settings,
} from "@neutron/contracts/lite";
import type { HotkeyStatus, ShellHost } from "./host.js";
import {
  HotkeyRecorder,
  displayChord,
  suggestedOpenKey,
} from "./HotkeyRecorder.js";
import { Banner } from "./shell/chrome.js";
import { Section } from "./shell/pane.js";
import { useAccessibilityPolling } from "./useAccessibilityPolling.js";

interface Props {
  host: ShellHost;
  /** The settings document: the bindings as saved. */
  settings: Settings | null;
  /** Lifted live hotkey status from the shell (catches startup conflicts before this tab mounts). */
  hotkeyStatus?: HotkeyStatus | null;
  /** Lifted observed hotkey summon flag from the shell. */
  hotkeyHeard?: boolean;
  /** Notify parent when bindings change (rebind or `hotkey.status`) so switching tabs never reverts. */
  onBindingsChanged?: (bindings: HotkeyBinding[]) => void;
}

type Action = HotkeyBinding["action"];

/** What is wrong with a shortcut, if anything; `action` says which row. */
type Issue = { action: Action } &
  /** A new chord was refused; the old one is still active. */
  (
    | { kind: "taken"; binding: string; takenBy?: string; detail?: string }
    /** The saved chord couldn't be registered at startup: nothing is listening. */
    | { kind: "unregistered"; binding: string; detail?: string }
    | { kind: "failed"; binding: string; detail: string }
    /** The chord is already the other row's: never sent to the host. */
    | { kind: "duplicate"; binding: string; detail?: undefined }
  );

const NAMES: Record<Action, string> = {
  "capture.quick": "New capture",
  "app.toggle": "Open Spark",
};

const sameKeys = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The row a refused chord belongs to (New capture when nothing matches). */
const actionOf = (bindings: HotkeyBinding[], keys: string): Action =>
  bindings.find((b) => sameKeys(b.keys, keys))?.action ?? "capture.quick";

type Heard = "registered" | "heard" | null;

export function HotkeySettings({
  host,
  settings,
  hotkeyStatus,
  hotkeyHeard,
  onBindingsChanged,
}: Props): React.JSX.Element {
  const { platform } = host;
  const [local, setLocal] = useState<HotkeyBinding[] | null>(() =>
    hotkeyStatus && hotkeyStatus.bindings.length > 0
      ? hotkeyStatus.bindings
      : null,
  );
  const [saving, setSaving] = useState(false);
  const [issue, setIssue] = useState<Issue | null>(() => {
    const refused = hotkeyStatus?.conflicts[0];
    return refused
      ? {
          kind: "unregistered",
          action: actionOf(hotkeyStatus.bindings, refused.binding),
          binding: refused.binding,
          detail: refused.reason,
        }
      : null;
  });
  const [heard, setHeard] = useState<Heard>(() => {
    if (hotkeyStatus?.conflicts[0]) return null;
    if (hotkeyHeard) return "heard";
    return hotkeyStatus ? "registered" : null;
  });
  const [openHeard, setOpenHeard] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const recorder = useRef<HTMLButtonElement | null>(null);
  const openRecorder = useRef<HTMLButtonElement | null>(null);
  const onBindingsChangedRef = useRef(onBindingsChanged);
  onBindingsChangedRef.current = onBindingsChanged;

  const {
    status: accessibilityStatus,
    restartSuggested,
    markOpenedSettings: markAccessibilityOpened,
  } = useAccessibilityPolling(host, heard !== "heard");

  // What the host holds wins over what we set ourselves once `settings.rev` advances.
  const rev = settings?.rev;
  const prevRevRef = useRef(rev);
  useEffect(() => {
    if (rev !== undefined && rev !== prevRevRef.current) {
      prevRevRef.current = rev;
      setLocal(null);
    }
  }, [rev]);

  const settingsRevRef = useRef(rev ?? -1);
  settingsRevRef.current = rev ?? -1;

  // Sync with host settings on mount in case a prior rebind advanced settings
  // before the parent's `settings` prop caught up across tab switches.
  useEffect(() => {
    let live = true;
    host.invoke("settings.get", {}).then(
      (fresh) => {
        if (!live) return;
        if (fresh.rev > settingsRevRef.current) {
          setLocal(fresh.hotkeys);
          onBindingsChangedRef.current?.(fresh.hotkeys);
        }
      },
      () => {
        // Best-effort: existing settings prop remains shown.
      },
    );
    return () => {
      live = false;
    };
  }, [host]);

  const applyStatus = useCallback((p: HotkeyStatus, notify: boolean) => {
    if (p.bindings.length > 0) {
      setLocal(p.bindings);
      if (notify) onBindingsChangedRef.current?.(p.bindings);
    }
    const refused = p.conflicts[0];
    if (refused) {
      const action = actionOf(p.bindings, refused.binding);
      setIssue({
        kind: "unregistered",
        action,
        binding: refused.binding,
        detail: refused.reason,
      });
      if (action === "capture.quick") setHeard(null);
    } else {
      setIssue(null);
      setHeard((cur) => (cur === "heard" ? "heard" : "registered"));
    }
  }, []);

  // Follow lifted hotkey status and observed-hotkey updates from the parent.
  const prevStatusRef = useRef(hotkeyStatus);
  useEffect(() => {
    if (hotkeyStatus === prevStatusRef.current) return;
    prevStatusRef.current = hotkeyStatus;
    if (hotkeyStatus) applyStatus(hotkeyStatus, false);
  }, [hotkeyStatus, applyStatus]);

  useEffect(() => {
    if (hotkeyHeard) setHeard("heard");
  }, [hotkeyHeard]);

  const bindings = local ?? settings?.hotkeys ?? [];
  const quick = bindings.find((b) => b.action === "capture.quick");
  const open = bindings.find((b) => b.action === "app.toggle");

  // Live status: the host reports a refused registration, never silently.
  useEffect(() => {
    const stopStatus = host.onHotkeyStatus((p) => {
      applyStatus(p, true);
    });
    // The real hotkey summoned the capture window: observed, not assumed.
    const stopHeard = host.onCaptureSummoned((p) => {
      if (p.source === "hotkey") setHeard("heard");
    });
    // Open Spark showed or hid this window: either way the key works.
    const stopToggled = host.onMainToggled(() => {
      setOpenHeard(true);
    });
    return () => {
      stopStatus();
      stopHeard();
      stopToggled();
    };
  }, [host, applyStatus]);

  // A conflict puts focus on that row's recorder, so the next key is the new chord.
  const issueKind = issue?.kind;
  const issueAction = issue?.action;
  useEffect(() => {
    if (
      issueKind === "taken" ||
      issueKind === "unregistered" ||
      issueKind === "duplicate"
    ) {
      (issueAction === "app.toggle" ? openRecorder : recorder).current?.focus();
    }
  }, [issueKind, issueAction]);

  /**
   * Set one row's chord (`null` turns Open Spark off). A chord the other row
   * already uses is refused here; anything else goes to `hotkey.rebind`.
   */
  const rebind = useCallback(
    (action: Action, keys: string | null) => {
      const other = bindings.find(
        (b) => b.action !== action && keys !== null && sameKeys(b.keys, keys),
      );
      if (other && keys !== null) {
        setIssue({ kind: "duplicate", action, binding: keys });
        return;
      }
      setIssue(null);
      setSaving(true);
      const has = bindings.some((b) => b.action === action);
      const next =
        keys === null
          ? bindings.filter((b) => b.action !== action)
          : has
            ? bindings.map((b) => (b.action === action ? { ...b, keys } : b))
            : [...bindings, { id: "open", action, keys }];
      host.invoke("hotkey.rebind", { bindings: next }).then(
        (r) => {
          setLocal(r.bindings);
          if (action === "capture.quick") setHeard("registered");
          else setOpenHeard(false);
          setSaving(false);
          onBindingsChangedRef.current?.(r.bindings);
        },
        (e: unknown) => {
          // The old binding stays active: `bindings` is untouched.
          if (e instanceof CommandError && e.error.class === "hotkey_taken") {
            const taken = e.error;
            setIssue({
              kind: "taken",
              action,
              binding: taken.binding || keys || "",
              ...(taken.takenBy && { takenBy: taken.takenBy }),
              ...(taken.message && { detail: taken.message }),
            });
          } else {
            setIssue({
              kind: "failed",
              action,
              binding: keys ?? "",
              detail: e instanceof Error ? e.message : String(e),
            });
          }
          setSaving(false);
        },
      );
    },
    [host, bindings],
  );

  const openPane = useCallback(
    (pane: "keyboard" | "accessibility") => {
      if (pane === "accessibility") markAccessibilityOpened();
      host.invoke("system.open_settings", { pane }).catch(() => {
        // The deep link is best-effort; the guidance beside it always stays.
      });
    },
    [host, markAccessibilityOpened],
  );

  const restartApp = useCallback(() => {
    if (restarting) return;
    setRestarting(true);
    host.invoke("system.restart", {}).catch(() => {
      setRestarting(false);
    });
  }, [host, restarting]);

  const os = platform.os === "macos" ? "macOS" : "Windows";
  const label = (keys: string) => displayChord(keys, platform);
  const current = quick ? label(quick.keys) : "";
  const suggested = suggestedOpenKey(platform);

  let banner: React.JSX.Element | null = null;
  if (issue) {
    const who = issue.kind === "taken" && issue.takenBy;
    const otherName =
      NAMES[issue.action === "app.toggle" ? "capture.quick" : "app.toggle"];
    const refused =
      issue.kind === "failed"
        ? "Couldn't change the shortcut."
        : issue.kind === "duplicate"
          ? `${label(issue.binding)} is already your ${otherName} shortcut.`
          : who
            ? `${label(issue.binding)} is held by ${who}.`
            : `${label(issue.binding)} is taken by another app or by ${os}.`;
    const row = issue.action === "app.toggle" ? open : quick;
    const still = row
      ? `Your shortcut is still ${label(row.keys)}.`
      : "Open Spark is still off.";
    const cause =
      issue.kind === "unregistered"
        ? "Spark can't hear it until you pick another shortcut."
        : `${still}${issue.kind === "taken" || issue.kind === "duplicate" ? " Pick a different one." : ""}`;
    banner = (
      <Banner
        alert
        label={refused}
        cause={cause}
        {...(issue.detail && { detail: issue.detail })}
        action={
          issue.kind === "failed"
            ? {
                label: "Dismiss",
                run: () => {
                  setIssue(null);
                },
              }
            : {
                label: "Choose another",
                run: () => {
                  (issue.action === "app.toggle"
                    ? openRecorder
                    : recorder
                  ).current?.focus();
                },
              }
        }
      />
    );
  }

  const captureIssue = issue?.action === "capture.quick" ? issue : null;
  const openIssue = issue?.action === "app.toggle" ? issue : null;
  const state =
    captureIssue?.kind === "unregistered"
      ? "Not registered"
      : heard === "heard"
        ? "Heard it"
        : heard === "registered"
          ? "Registered"
          : null;
  const line =
    captureIssue?.kind === "unregistered"
      ? "Another app or the OS holds it, so Spark can't hear it."
      : heard === "heard"
        ? "Heard it. The shortcut works from other apps."
        : "Press it from any app to try it.";

  return (
    <div className="pane">
      <Section
        id="shortcuts-capture"
        title="Capture"
        help="Click the shortcut, then press the new one. It's tested at once: if something else holds it you'll see why, and your current shortcut keeps working."
      >
        {quick ? (
          <ul className="pane-rows">
            <li className="pane-row">
              <div className="pane-row-main">
                <span className="pane-label">New capture</span>{" "}
                {state && (
                  <span className="shell-status-label" role="status">
                    {state}
                  </span>
                )}
                <p className="pane-desc">{line}</p>
              </div>
              <HotkeyRecorder
                value={quick.keys}
                label={`Rebind quick capture hotkey (currently ${current})`}
                disabled={saving}
                platform={platform}
                buttonRef={recorder}
                onRecord={(keys) => {
                  rebind("capture.quick", keys);
                }}
              />
            </li>
          </ul>
        ) : (
          <p className="pane-note">
            {settings ? "No capture shortcut is set." : "Loading…"}
          </p>
        )}
        {captureIssue && banner}
      </Section>

      <Section
        id="shortcuts-open"
        title="Open Spark"
        help="Shows Spark on your Inbox from any app. Press it again while Spark is in front to hide it."
      >
        <ul className="pane-rows">
          <li className="pane-row">
            <div className="pane-row-main">
              <span className="pane-label">Open Spark</span>{" "}
              {open && (openIssue?.kind === "unregistered" || openHeard) && (
                <span className="shell-status-label" role="status">
                  {openIssue?.kind === "unregistered"
                    ? "Not registered"
                    : "Heard it"}
                </span>
              )}
              <p className="pane-desc">
                {!open
                  ? "Off."
                  : openIssue?.kind === "unregistered"
                    ? "Another app or the OS holds it, so Spark can't hear it."
                    : openHeard
                      ? "Heard it. The shortcut works from other apps."
                      : "Press it from any app to try it."}
              </p>
            </div>
            <HotkeyRecorder
              value={open?.keys ?? ""}
              label={
                open
                  ? `Rebind Open Spark hotkey (currently ${label(open.keys)})`
                  : "Choose an Open Spark hotkey"
              }
              disabled={saving}
              platform={platform}
              buttonRef={openRecorder}
              onRecord={(keys) => {
                rebind("app.toggle", keys);
              }}
            />
          </li>
        </ul>
        <div className="pane-actions pane-actions-start">
          {open ? (
            <button
              type="button"
              className="shell-link"
              disabled={saving}
              onClick={() => {
                rebind("app.toggle", null);
              }}
            >
              Turn off
            </button>
          ) : (
            <button
              type="button"
              className="shell-link"
              disabled={saving}
              onClick={() => {
                rebind("app.toggle", suggested);
              }}
            >
              Use {label(suggested)}
            </button>
          )}
        </div>
        {openIssue && banner}
      </Section>

      {platform.os === "macos" && (
        <Section
          id="shortcuts-mac"
          title="On a Mac"
          help={
            <>
              On most Mac keyboards F2 needs the <kbd>fn</kbd> key, unless
              &ldquo;Use F1, F2, etc. as standard function keys&rdquo; is turned
              on. If Spark can&apos;t hear the shortcut from other apps, it
              needs Accessibility access.
            </>
          }
        >
          {platform.hasMacHotkeyOnboarding &&
            heard !== "heard" &&
            accessibilityStatus &&
            accessibilityStatus !== "not_applicable" && (
              <p className="pane-desc" role="status" aria-live="polite">
                Accessibility:{" "}
                <span className="shell-status-label">
                  {accessibilityStatus === "granted"
                    ? "Granted"
                    : "Needs Accessibility access"}
                </span>
              </p>
            )}
          <div className="pane-actions pane-actions-start">
            <button
              type="button"
              className="shell-link"
              onClick={() => {
                openPane("keyboard");
              }}
            >
              Open Keyboard Settings
            </button>
            <button
              type="button"
              className="shell-link"
              onClick={() => {
                openPane("accessibility");
              }}
            >
              Open Accessibility Settings
            </button>
            {platform.hasMacHotkeyOnboarding &&
              heard !== "heard" &&
              accessibilityStatus === "granted" &&
              restartSuggested && (
                <button
                  type="button"
                  className="shell-button-primary"
                  disabled={restarting}
                  onClick={restartApp}
                >
                  {restarting ? "Restarting…" : "Restart Spark"}
                </button>
              )}
          </div>
        </Section>
      )}
    </div>
  );
}
