/**
 * macOS Accessibility permission polling hook (N4 / H20, S17).
 *
 * Polls `system.accessibility_status` every 1500 ms ONLY while:
 * - `host.platform.hasMacHotkeyOnboarding` is true (macOS),
 * - `active` is true (e.g. onboarding hotkey step or Settings → Shortcuts while
 *   the hotkey has not been heard yet),
 * - the document is visible (`document.visibilityState === "visible"`), and
 * - the window is focused (stops immediately on `blur` / `visibilitychange`
 *   hidden, unmount, or `active` becoming false — NFR-9 zero idle polling).
 *
 * Surfaces `restartSuggested` when status transitions `denied -> granted` or
 * when status is `granted` after the user opened Accessibility Settings.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AccessibilityStatus } from "@neutron/contracts/lite";
import type { ShellHost } from "./host.js";

export const ACCESSIBILITY_POLL_MS = 1500;

export interface AccessibilityPollingResult {
  status: AccessibilityStatus | null;
  restartSuggested: boolean;
  /** Call when the user opens macOS Accessibility System Settings. */
  markOpenedSettings: () => void;
}

export function useAccessibilityPolling(
  host: ShellHost,
  active: boolean,
): AccessibilityPollingResult {
  const enabled = host.platform.hasMacHotkeyOnboarding && active;
  const [status, setStatus] = useState<AccessibilityStatus | null>(null);
  const [restartSuggested, setRestartSuggested] = useState(false);
  const sawDeniedRef = useRef(false);
  const openedSettingsRef = useRef(false);

  const markOpenedSettings = useCallback(() => {
    openedSettingsRef.current = true;
  }, []);

  useEffect(() => {
    if (!enabled) return;

    let live = true;
    let inFlight = false;
    let stoppedNotApplicable = false;
    let focused = true;
    let timer: ReturnType<typeof setInterval> | null = null;

    const shouldPoll = (): boolean =>
      live &&
      !stoppedNotApplicable &&
      document.visibilityState === "visible" &&
      focused;

    const stopTimer = (): void => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const pollOnce = (): void => {
      if (!shouldPoll() || inFlight) return;
      inFlight = true;
      host
        .invoke("system.accessibility_status", {})
        .then((res) => {
          if (!live) return;
          setStatus(res.status);
          if (res.status === "not_applicable") {
            stoppedNotApplicable = true;
            stopTimer();
            return;
          }
          if (res.status === "denied") {
            sawDeniedRef.current = true;
          } else if (sawDeniedRef.current || openedSettingsRef.current) {
            setRestartSuggested(true);
          }
        })
        .catch(() => {
          // Best-effort polling: ignore transient errors without interrupting onboarding.
        })
        .finally(() => {
          inFlight = false;
        });
    };

    const startPolling = (): void => {
      if (!shouldPoll() || timer !== null) return;
      pollOnce();
      timer = setInterval(pollOnce, ACCESSIBILITY_POLL_MS);
    };

    const onVisibilityChange = (): void => {
      if (shouldPoll()) startPolling();
      else stopTimer();
    };

    const onBlur = (): void => {
      focused = false;
      stopTimer();
    };

    const onFocus = (): void => {
      focused = true;
      if (shouldPoll()) startPolling();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);

    if (shouldPoll()) {
      startPolling();
    }

    return () => {
      live = false;
      stopTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [host, enabled]);

  return {
    status: host.platform.hasMacHotkeyOnboarding ? status : null,
    restartSuggested: host.platform.hasMacHotkeyOnboarding && restartSuggested,
    markOpenedSettings,
  };
}
