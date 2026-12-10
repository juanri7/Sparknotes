/**
 * First run in the Gallery frame (EXPERIENCE.md "First Run & Carry-over"):
 * S16 fresh welcome and S17 macOS hotkey help, one decision per screen.
 * Stable has no carry-over (S15) and no starter pick (S21): the companion is
 * Mur. It takes the whole window, like the mock's full-window screens, and
 * `MainRootV2` shows it while `onboardingCompletedAt` is absent.
 *
 * The hotkey check only claims what it observed (the host's
 * `capture.summoned`, source "hotkey").
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Fragment, type ReactNode } from "react";
import { CommandError, type HotkeyBinding } from "@neutron/contracts/lite";
import { Mur, type MurState } from "@neutron/ui-companion";
import { murSizes } from "@neutron/ui-tokens";
import type { ShellHost } from "../host.js";
import { HotkeyRecorder, suggestedOpenKey } from "../HotkeyRecorder.js";
import { useAccessibilityPolling } from "../useAccessibilityPolling.js";
import type { SettingsPatch } from "./appearance.js";
import { Footer, Keycap, hotkeyLabel } from "./chrome.js";
import type { SettingsPane } from "./SettingsFrame.js";

type Step = "welcome" | "startup" | "hotkey" | "openkey" | "finale";

/** The fresh-welcome screens, in order, for the footer counter. */
const FRESH: readonly Step[] = ["welcome", "startup", "hotkey", "openkey"];

type SweepModule = typeof import("./vendor/liquid-glass/glass-sweep");

/** The page turns within about a second; past this the finale ends anyway. */
const SWEEP_SAFETY_MS = 4000;

/** The sweep's colours, deep to pale (Mur's reds). */
const MUR_SWEEP = ["#7a1206", "#e3301c", "#ff8a6b", "#ffe2d6"] as const;

/** Stored across `system.restart` so S17 onboarding resumes on the hotkey step. */
const RESUME_STEP_KEY = "neutron.firstrun.resumeStep";

function readResumeHotkeyStep(manual: boolean): boolean {
  if (manual) return false;
  try {
    return window.localStorage.getItem(RESUME_STEP_KEY) === "hotkey";
  } catch {
    return false;
  }
}

function writeResumeHotkeyStep(): void {
  try {
    window.localStorage.setItem(RESUME_STEP_KEY, "hotkey");
  } catch {
    // Storage may be unavailable; onboarding still restarts cleanly without it.
  }
}

function clearResumeHotkeyStep(): void {
  try {
    window.localStorage.removeItem(RESUME_STEP_KEY);
  } catch {
    // Ignore storage cleanup errors.
  }
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export interface FirstRunProps {
  host: ShellHost;
  /** Settings -> General replays onboarding. */
  replay?: boolean;
  /** Settings writes go through the shell's one-at-a-time store. */
  update: (patch: SettingsPatch) => Promise<void>;
  /** Leave first run; `pane` opens Settings there. */
  onDone: (pane?: SettingsPane) => void;
  /** The shell's toast, so a failed write still shows. */
  children?: ReactNode;
}

function Screen({
  mur,
  title,
  children,
}: {
  mur: MurState;
  title: ReactNode;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <section className="shell-firstrun-screen" aria-labelledby="firstrun-title">
      <div className="shell-firstrun-companion">
        <Mur state={mur} size={murSizes.emptyState} />
      </div>
      <h1 id="firstrun-title" className="shell-firstrun-title">
        {title}
      </h1>
      {children}
    </section>
  );
}

export function FirstRun({
  host,
  replay = false,
  update,
  onDone,
  children,
}: FirstRunProps): React.JSX.Element {
  const { platform } = host;
  const resumedHotkeyRef = useRef(readResumeHotkeyStep(replay));
  const [step, setStep] = useState<Step>(() =>
    resumedHotkeyRef.current ? "hotkey" : "welcome",
  );
  const [error, setError] = useState<string | null>(null);
  const [chord, setChord] = useState("F2");
  const [autostart, setAutostart] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [heard, setHeard] = useState(false);
  const [bindings, setBindings] = useState<HotkeyBinding[]>([]);
  const [openHeard, setOpenHeard] = useState(false);
  const [help, setHelp] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const primary = useRef<HTMLButtonElement | null>(null);
  const fallbackFocus = useRef<HTMLButtonElement | null>(null);

  const {
    status: accessibilityStatus,
    restartSuggested,
    markOpenedSettings: markAccessibilityOpened,
  } = useAccessibilityPolling(host, step === "hotkey" && !heard);

  // Consume any post-restart resume marker once mounted (not during render, so
  // React StrictMode double-invocation preserves the initial step).
  useEffect(() => {
    if (resumedHotkeyRef.current) {
      clearResumeHotkeyStep();
    }
  }, []);

  const hotkey = hotkeyLabel(chord, platform);

  // The chord that is actually bound, for every screen that names it.
  const readChord = useCallback(() => {
    host
      .invoke("settings.get", {})
      .then((s) => {
        setBindings(s.hotkeys);
        const quick = s.hotkeys.find((b) => b.action === "capture.quick");
        if (quick) setChord(quick.keys);
      })
      .catch(() => {
        // The default stays on screen; nothing here depends on it.
      });
  }, [host]);
  useEffect(() => {
    readChord();
  }, [readChord, step]);

  // Launch at login is the OS's truth.
  useEffect(() => {
    if (step !== "startup") return;
    let live = true;
    host
      .invoke("autostart.status", {})
      .then((s) => {
        if (live) setAutostart(s.enabled);
      })
      .catch((e: unknown) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [host, step]);

  /**
   * Set one hotkey from onboarding through `hotkey.rebind` (the same atomic
   * swap Settings uses). A changed capture key restarts the live test; a key
   * the other shortcut already has, or another app holds, is said here.
   */
  const rebindTo = useCallback(
    (action: HotkeyBinding["action"], keys: string) => {
      const base: HotkeyBinding[] =
        bindings.length > 0
          ? bindings
          : [{ id: "capture", action: "capture.quick", keys: chord }];
      const label = hotkeyLabel(keys, platform);
      const clash = base.find(
        (b) =>
          b.action !== action && b.keys.toLowerCase() === keys.toLowerCase(),
      );
      if (clash) {
        setError(
          `${label} is already your ${clash.action === "capture.quick" ? "New capture" : "Open Spark"} shortcut.`,
        );
        return;
      }
      const next = base.some((b) => b.action === action)
        ? base.map((b) => (b.action === action ? { ...b, keys } : b))
        : [...base, { id: "open", action, keys }];
      host.invoke("hotkey.rebind", { bindings: next }).then(
        (r) => {
          setBindings(r.bindings);
          setError(null);
          if (action === "capture.quick") {
            setChord(keys);
            setHeard(false);
          } else {
            setOpenHeard(false);
          }
        },
        (e: unknown) => {
          setError(
            e instanceof CommandError && e.error.class === "hotkey_taken"
              ? `${label} is taken by another app. Try another.`
              : message(e),
          );
        },
      );
    },
    [bindings, chord, host, platform],
  );
  const openKeys = bindings.find((b) => b.action === "app.toggle")?.keys;
  const suggested = suggestedOpenKey(platform);

  // While first run is up, Open Spark only brings Spark forward: trying the
  // key must never hide the screen being set up. Closing first run unpins.
  useEffect(() => {
    void host.invoke("main.pin", { pinned: true }).catch(() => undefined);
    return () => {
      void host.invoke("main.pin", { pinned: false }).catch(() => undefined);
    };
  }, [host]);

  // Open Spark showed this window: the key works.
  useEffect(() => {
    if (step !== "openkey") return;
    return host.onMainToggled(() => {
      setOpenHeard(true);
    });
  }, [host, step]);

  // Press-to-try: only the real hotkey counts (the tray and the main window
  // summon the same window, and say so in `source`).
  useEffect(() => {
    if (step !== "hotkey") return;
    return host.onCaptureSummoned((p) => {
      if (p.source === "hotkey") setHeard(true);
    });
  }, [host, step]);

  // The primary action takes focus on each screen, so Enter does the obvious thing.
  // Never focus a disabled button: while Continue is disabled on the hotkey
  // step, focus an enabled interactive control instead.
  useEffect(() => {
    const btn = primary.current;
    if (btn && !btn.disabled) {
      btn.focus();
    } else {
      fallbackFocus.current?.focus();
    }
  }, [step, heard]);

  const finish = useCallback(
    (pane?: SettingsPane) => {
      clearResumeHotkeyStep();
      void update({ onboardingCompletedAt: new Date().toISOString() });
      onDone(pane);
    },
    [update, onDone],
  );

  // The closing moment: the companion grows in the middle, then the
  // liquid-glass sweep (MIT, vendor/liquid-glass) turns the page to the Inbox.
  const finaleCompanion = useRef<HTMLDivElement | null>(null);
  const sweeping = useRef(false);
  const toFinale = () => {
    setStep("finale");
  };
  // The sweep's code loads on the last steps before it, and its first-time work
  // (a picture of the page, its shaders) is done while the finale settles,
  // so the press only plays it. Nothing of it loads outside onboarding.
  const sweepMod = useRef<Promise<SweepModule> | null>(null);
  useEffect(() => {
    if (step !== "openkey" && step !== "finale") return;
    sweepMod.current ??= import("./vendor/liquid-glass/glass-sweep");
    if (step !== "finale") return;
    let stop: (() => void) | undefined;
    let live = true;
    void sweepMod.current.then((m) => {
      const el = finaleCompanion.current;
      if (live && el) stop = m.warmSweep(el, "center");
    });
    return () => {
      live = false;
      stop?.();
    };
  }, [step]);
  const sweepOut = () => {
    if (sweeping.current) return;
    sweeping.current = true;
    // Once, whichever comes first: the sweep turning the page, the sweep not
    // playing, or the safety net (a sweep that starts but never turns it).
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      flushSync(() => {
        finish();
      });
    };
    const el = finaleCompanion.current;
    sweepMod.current ??= import("./vendor/liquid-glass/glass-sweep");
    void sweepMod.current
      .then((m) => {
        if (!el) {
          done();
          return;
        }
        const played = m.sweepPage({
          ...m.sweepFrom(el, "center"),
          colors: MUR_SWEEP,
          // Nothing to wait on: a short lean, then the wave.
          tune: { gather: 250, snap: 200, run: 1400 },
          work: Promise.resolve(),
          change: done,
        });
        if (!played) done();
        else window.setTimeout(done, SWEEP_SAFETY_MS);
      })
      .catch(done);
  };

  const toggleAutostart = useCallback(
    (enabled: boolean) => {
      setAutostartBusy(true);
      void host
        .invoke("autostart.set", { enabled })
        .then((s) => {
          setAutostart(s.enabled);
        })
        .catch((e: unknown) => {
          setError(message(e));
        })
        .finally(() => {
          setAutostartBusy(false);
        });
    },
    [host],
  );

  const openPane = useCallback(
    (pane: "keyboard" | "accessibility") => {
      if (pane === "accessibility") markAccessibilityOpened();
      host.invoke("system.open_settings", { pane }).catch((e: unknown) => {
        setError(message(e));
      });
    },
    [host, markAccessibilityOpened],
  );

  const restartApp = useCallback(async () => {
    if (restarting) return;
    setRestarting(true);
    setError(null);
    writeResumeHotkeyStep();
    try {
      await host.invoke("system.restart", {});
    } catch (e: unknown) {
      clearResumeHotkeyStep();
      setRestarting(false);
      setError(message(e));
    }
  }, [host, restarting]);

  const fresh = FRESH.includes(step);
  const counter = fresh
    ? `${String(FRESH.indexOf(step) + 1)} / ${String(FRESH.length)}`
    : "";
  const continueDisabled = step === "hotkey" && !heard;
  const hints = continueDisabled ? [] : [{ keys: ["↵"], label: "Continue" }];

  let body: React.JSX.Element;
  switch (step) {
    case "welcome":
      body = (
        <Screen mur="idle" title="Welcome to Spark.">
          <p className="shell-firstrun-line">
            Capture a thought from anywhere, then sort it out later.
          </p>
          <p className="shell-firstrun-line">
            Spark lives in your {platform.trayName}. Closing this window keeps
            it there, ready for <Keycap keys={[hotkey]} />.
          </p>
          <div className="shell-firstrun-actions">
            <button
              ref={primary}
              type="button"
              className="shell-button-primary"
              onClick={() => {
                setStep("startup");
              }}
            >
              Continue
              <Keycap keys={["↵"]} />
            </button>
          </div>
        </Screen>
      );
      break;

    case "startup":
      body = (
        <Screen mur="idle" title="Start Spark at login?">
          <p className="shell-firstrun-line">
            Off until you choose it. When on, Spark starts quietly in your{" "}
            {platform.trayName}, with no window until you press{" "}
            <Keycap keys={[hotkey]} />.
          </p>
          <label className="shell-firstrun-switch">
            <input
              type="checkbox"
              role="switch"
              checked={autostart}
              disabled={autostartBusy}
              onChange={(e) => {
                toggleAutostart(e.target.checked);
              }}
            />
            Launch at login
          </label>
          {error && (
            <p className="shell-firstrun-line" role="alert">
              {error}
            </p>
          )}
          <div className="shell-firstrun-actions">
            <button
              ref={primary}
              type="button"
              className="shell-button-primary"
              onClick={() => {
                setStep("hotkey");
              }}
            >
              Continue
              <Keycap keys={["↵"]} />
            </button>
          </div>
        </Screen>
      );
      break;

    case "hotkey":
      body = (
        <Screen
          mur={heard ? "happy" : "attentive"}
          title={
            heard ? (
              `Got it, ${hotkey} works.`
            ) : (
              <>
                Press <Keycap keys={[hotkey]} /> to try it.
              </>
            )
          }
        >
          <p className="shell-firstrun-line" role="status">
            {heard
              ? "Spark heard it from outside the app, and the capture window opened for real."
              : `Press it now, from any app. Waiting to hear ${hotkey}…`}
          </p>
          {platform.hasMacHotkeyOnboarding &&
            !heard &&
            accessibilityStatus &&
            accessibilityStatus !== "not_applicable" && (
              <div
                className="shell-firstrun-permission"
                role="status"
                aria-live="polite"
              >
                <div className="shell-firstrun-permission-row">
                  <span className="shell-firstrun-permission-label">
                    Accessibility
                  </span>
                  <span className="shell-status-label">
                    {accessibilityStatus === "granted"
                      ? "Granted"
                      : "Needs Accessibility access"}
                  </span>
                </div>
                {accessibilityStatus === "denied" && (
                  <div className="shell-firstrun-permission-actions">
                    <p className="shell-firstrun-line">
                      Spark needs Accessibility access to hear {hotkey} from
                      other apps.
                    </p>
                    <button
                      type="button"
                      className="shell-link"
                      onClick={() => {
                        openPane("accessibility");
                      }}
                    >
                      Open Accessibility Settings
                    </button>
                  </div>
                )}
                {accessibilityStatus === "granted" && restartSuggested && (
                  <div className="shell-firstrun-permission-actions">
                    <p className="shell-firstrun-line">
                      Accessibility access is on. Restart Spark so {hotkey}{" "}
                      starts working from other apps.
                    </p>
                    <button
                      type="button"
                      className="shell-button-primary"
                      disabled={restarting}
                      onClick={() => {
                        void restartApp();
                      }}
                    >
                      {restarting ? "Restarting…" : "Restart Spark"}
                    </button>
                  </div>
                )}
              </div>
            )}
          {help && !heard && (
            <div className="shell-firstrun-help">
              {platform.hasMacHotkeyOnboarding ? (
                <>
                  <p>
                    On most Mac keyboards, F2 needs the fn key, unless
                    &ldquo;Use F1, F2, etc. as standard function keys&rdquo; is
                    on.
                  </p>
                  <button
                    type="button"
                    className="shell-link"
                    onClick={() => {
                      openPane("keyboard");
                    }}
                  >
                    Open Keyboard Settings
                  </button>
                  {accessibilityStatus !== "denied" && (
                    <>
                      <p>
                        Spark needs Accessibility access to hear {hotkey} from
                        other apps.
                      </p>
                      <button
                        type="button"
                        className="shell-link"
                        onClick={() => {
                          openPane("accessibility");
                        }}
                      >
                        Open Accessibility Settings
                      </button>
                    </>
                  )}
                  <p>
                    Then press {hotkey} again. This screen confirms when it
                    hears it.
                  </p>
                </>
              ) : (
                <p>
                  Another app may be holding {hotkey}. You can pick a different
                  shortcut instead.
                </p>
              )}
              <HotkeyRecorder
                value={chord}
                label="Choose a different key"
                platform={platform}
                onRecord={(keys) => {
                  rebindTo("capture.quick", keys);
                }}
              />
              <button
                type="button"
                className="shell-link"
                onClick={() => {
                  finish("shortcuts");
                }}
              >
                Use a different shortcut
              </button>
            </div>
          )}
          {error && (
            <p className="shell-firstrun-line" role="alert">
              {error}
            </p>
          )}
          <div className="shell-firstrun-actions">
            <button
              ref={primary}
              type="button"
              className="shell-button-primary"
              disabled={!heard}
              onClick={() => {
                setError(null);
                setStep("openkey");
              }}
            >
              Continue
              {heard && <Keycap keys={["↵"]} />}
            </button>
            {!heard && (
              <>
                <button
                  ref={fallbackFocus}
                  type="button"
                  className="shell-link"
                  aria-expanded={help}
                  onClick={() => {
                    setHelp((h) => !h);
                  }}
                >
                  It&apos;s not working
                </button>
                <button
                  type="button"
                  className="shell-link"
                  onClick={() => {
                    setError(null);
                    setStep("openkey");
                  }}
                >
                  Skip for now
                </button>
              </>
            )}
          </div>
        </Screen>
      );
      break;

    case "openkey": {
      const leave = toFinale;
      const openLabel = openKeys ? hotkeyLabel(openKeys, platform) : "";
      body = (
        <Screen
          mur={openHeard ? "happy" : "attentive"}
          title="Want a key that opens Spark?"
        >
          <p className="shell-firstrun-line">
            Optional. It shows your Inbox from any app, and hides Spark when
            it&apos;s in front.
          </p>
          {openKeys && (
            <p className="shell-firstrun-line" role="status">
              {openHeard
                ? `Got it, ${openLabel} works.`
                : `Press ${openLabel} to try it. Spark comes forward wherever you are.`}
            </p>
          )}
          {error && (
            <p className="shell-firstrun-line" role="alert">
              {error}
            </p>
          )}
          <div className="shell-firstrun-actions">
            {openKeys ? (
              <button
                ref={primary}
                type="button"
                className="shell-button-primary"
                onClick={leave}
              >
                Continue
                <Keycap keys={["↵"]} />
              </button>
            ) : (
              <button
                ref={primary}
                type="button"
                className="shell-button-primary"
                onClick={() => {
                  rebindTo("app.toggle", suggested);
                }}
              >
                Use {hotkeyLabel(suggested, platform)}
                <Keycap keys={["↵"]} />
              </button>
            )}
            <HotkeyRecorder
              value={openKeys ?? ""}
              label="Choose a different key"
              platform={platform}
              onRecord={(keys) => {
                rebindTo("app.toggle", keys);
              }}
            />
            {!openKeys && (
              <button type="button" className="shell-link" onClick={leave}>
                Skip
              </button>
            )}
          </div>
        </Screen>
      );
      break;
    }

    case "finale":
      body = (
        <section
          className="shell-firstrun-screen shell-firstrun-finale"
          aria-labelledby="firstrun-title"
        >
          <div
            ref={finaleCompanion}
            className="shell-firstrun-finale-companion"
          >
            <Mur state="happy" size={Math.round(murSizes.emptyState * 1.5)} />
          </div>
          <h1 id="firstrun-title" className="shell-firstrun-title">
            You&apos;re all set!
          </h1>
          <p className="shell-firstrun-line">
            Thanks for setting up Spark. Your next thought is one{" "}
            {hotkeyLabel(chord, platform)} away...
          </p>
          <div className="shell-firstrun-actions">
            <button
              ref={primary}
              type="button"
              className="shell-button-primary"
              onClick={sweepOut}
            >
              Enjoy Spark!
              <Keycap keys={["↵"]} />
            </button>
          </div>
        </section>
      );
      break;
  }

  return (
    <div className="shell shell-firstrun">
      {/* Keyed by step: each step mounts fresh, so its enter motion plays. */}
      <main className="shell-firstrun-main">
        <Fragment key={step}>{body}</Fragment>
      </main>
      <Footer counter={counter} hints={hints} />
      {children}
    </div>
  );
}
