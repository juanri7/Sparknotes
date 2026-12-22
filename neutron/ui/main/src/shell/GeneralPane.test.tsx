// @vitest-environment jsdom
/**
 * Settings → General (S14): launch at login, motion, and the updater. The
 * updater tests are the old update banner's, ported: the same consent flow
 * (check, download, later, restart with the editor flushed first, the soft busy
 * refusal, retry) now lives in the pane, and there is no banner anywhere.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { GeneralPane } from "./GeneralPane.js";
import { resolveAppearance } from "./appearance.js";
import { UNHEALTHY_UPDATE_NOTE, type UseUpdate } from "./useUpdate.js";
import { makeShellFake, type ShellFake } from "./testHost.js";

afterEach(cleanup);

interface Status {
  state: string;
  currentVersion: string;
  latestVersion?: string;
  stagedVersion?: string;
  busyLeaseCount: number;
  enrichBusy: boolean;
  rollbackAvailable: boolean;
  lastCheckAt?: string;
  error?: string;
}

const IDLE: Status = {
  state: "idle",
  currentVersion: "1.0.0",
  busyLeaseCount: 0,
  enrichBusy: false,
  rollbackAvailable: false,
};

function mount(
  opts: {
    status?: Status;
    applyResult?: { applied: boolean; deferredReason?: string };
    autostart?: boolean;
    sounds?: boolean;
  } = {},
) {
  const fake = makeShellFake([]);
  let status = opts.status ?? IDLE;
  const order: string[] = [];
  fake.on("update.status", () => status);
  fake.on("update.check", () => status);
  fake.on("update.download", () => status);
  fake.on("update.defer", () => status);
  fake.on("update.rollback", () => status);
  fake.on("update.apply", () => {
    order.push("apply");
    return opts.applyResult ?? { applied: true };
  });
  let enabled = opts.autostart ?? false;
  fake.on("autostart.status", () => ({ enabled }));
  fake.on("autostart.set", (r: { enabled: boolean }) => {
    enabled = r.enabled;
    return { enabled };
  });
  const update = vi.fn();
  const flushEditor = vi.fn(() => {
    order.push("flush");
    return Promise.resolve();
  });
  render(
    <GeneralPane
      host={fake.host}
      settings={
        opts.sounds === undefined
          ? fake.settings
          : { ...fake.settings, sounds: opts.sounds }
      }
      appearance={resolveAppearance(fake.settings)}
      update={update}
      flushEditor={flushEditor}
    />,
  );
  return {
    fake,
    update,
    order,
    setStatus: (s: Status) => {
      status = s;
    },
  };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const calls = (fake: ShellFake) => fake.calls.map((c) => c.command);

describe("Launch at login", () => {
  it("reads the OS state, and a click goes through autostart.set", async () => {
    const { fake } = mount();
    const sw = await screen.findByRole("switch", { name: "Launch at login" });
    await waitFor(() => {
      expect(sw.hasAttribute("disabled")).toBe(false);
    });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    // The state is in words, not just position: a status label beside it.
    expect(sw.textContent).toContain("Off");

    fireEvent.click(sw);
    await waitFor(() => {
      expect(sw.getAttribute("aria-checked")).toBe("true");
    });
    expect(fake.of("autostart.set")).toEqual([{ enabled: true }]);
    expect(sw.textContent).toContain("On");
  });

  it("names the tray and the bound hotkey, and says nothing opens until the key", async () => {
    mount();
    expect(
      await screen.findByText(/starts quietly in your notification area/i),
    ).toBeTruthy();
    expect(
      document.querySelector(".pane-desc .shell-keycap")?.textContent,
    ).toBe("F2");
  });

  it("when the OS refuses, says so and leaves the switch where it was", async () => {
    const { fake } = mount();
    fake.on("autostart.set", () => {
      throw new Error("access denied");
    });
    const sw = await screen.findByRole("switch", { name: "Launch at login" });
    await waitFor(() => {
      expect(sw.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(sw);
    expect(
      await screen.findByText("Couldn't change launch at login."),
    ).toBeTruthy();
    expect(sw.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(button("Dismiss"));
    expect(screen.queryByText("Couldn't change launch at login.")).toBeNull();
  });
});

describe("Motion", () => {
  it("writes motion to settings, and the current one is checked", () => {
    const { update } = mount();
    expect(
      screen
        .getByRole("radio", { name: "Match system" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "Reduced" }));
    expect(update).toHaveBeenCalledWith({ motion: "reduced" });
  });
});

describe("Sounds", () => {
  it("on by default, and the switch writes sounds", () => {
    const { update } = mount();
    const sw = screen.getByRole("switch", { name: "Sounds" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(
      screen.getByText("A click and a chime when you check off an action."),
    ).toBeTruthy();
    fireEvent.click(sw);
    expect(update).toHaveBeenCalledWith({ sounds: false });
  });

  it("with sounds off, the switch is off", () => {
    mount({ sounds: false });
    expect(
      screen
        .getByRole("switch", { name: "Sounds" })
        .getAttribute("aria-checked"),
    ).toBe("false");
  });
});

describe("Updates", () => {
  it("shows the version and a quiet check; nothing else is offered when idle", async () => {
    const { fake, setStatus } = mount();
    expect(await screen.findByText("1.0.0")).toBeTruthy();
    expect(
      screen.getByText("Spark checks quietly in the background."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull();
    // There is no banner in this shell.
    expect(screen.queryByTestId("update-banner")).toBeNull();

    setStatus({ ...IDLE, lastCheckAt: new Date().toISOString() });
    fireEvent.click(button("Check for updates"));
    await screen.findByText(/Up to date\. Last checked/);
    expect(calls(fake)).toContain("update.check");
    // A check only checks: it never downloads on its own.
    expect(calls(fake)).not.toContain("update.download");
  });

  it("offers Download and Later for an available update", async () => {
    const { fake } = mount({
      status: { ...IDLE, state: "available", latestVersion: "1.1.0" },
    });
    expect(await screen.findByText("Spark 1.1.0 is available.")).toBeTruthy();
    fireEvent.click(button("Download"));
    await waitFor(() => {
      expect(calls(fake)).toContain("update.download");
    });
    // The buttons stay disabled until the download call returns, not just
    // until it is sent; a click before then is dropped.
    await waitFor(() => {
      expect((button("Later") as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(button("Later"));
    await waitFor(() => {
      expect(calls(fake)).toContain("update.defer");
    });
  });

  it("downloading shows a determinate bar from update.progress", async () => {
    const { fake } = mount({
      status: { ...IDLE, state: "downloading", latestVersion: "1.1.0" },
    });
    expect(await screen.findByText("Downloading Spark 1.1.0…")).toBeTruthy();
    act(() => {
      fake.emitUpdate({
        name: "update.progress",
        payload: { version: "1.1.0", progress: 0.4 },
      });
    });
    const bar = screen.getByRole("progressbar", { name: "Download progress" });
    await waitFor(() => {
      expect(bar.getAttribute("value")).toBe("0.4");
    });
  });

  it("a staged update says to restart when you like, and applies only on the click", async () => {
    const { fake } = mount({
      status: { ...IDLE, state: "staged", stagedVersion: "1.1.0" },
    });
    expect(
      await screen.findByText("Update ready. Restart when you like."),
    ).toBeTruthy();
    expect(screen.getByText("Spark 1.1.0 will replace 1.0.0.")).toBeTruthy();
    expect(calls(fake)).not.toContain("update.apply");
    fireEvent.click(button("Restart now"));
    await waitFor(() => {
      expect(calls(fake)).toContain("update.apply");
    });
  });

  it("flushes the editor autosave before the consent restart", async () => {
    const { order } = mount({
      status: { ...IDLE, state: "staged", stagedVersion: "1.1.0" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Restart now" }));
    await waitFor(() => {
      expect(order).toEqual(["flush", "apply"]);
    });
  });

  it("says why a restart was refused, instead of restarting", async () => {
    mount({
      status: {
        ...IDLE,
        state: "staged",
        stagedVersion: "1.1.0",
        busyLeaseCount: 1,
      },
      applyResult: {
        applied: false,
        deferredReason: "A capture is in progress.",
      },
    });
    // The busy state is named up front: nothing prompts over an open capture.
    expect(
      await screen.findByText(/busy with a capture\. Restart waits/),
    ).toBeTruthy();
    fireEvent.click(button("Restart now"));
    expect(await screen.findByText("A capture is in progress.")).toBeTruthy();
  });

  it("a failed update names the version you're still on, with Retry and the raw error under Details", async () => {
    const { fake } = mount({
      status: { ...IDLE, state: "failed", error: "signature mismatch" },
    });
    expect(
      await screen.findByText("Update didn't install. You're still on 1.0.0."),
    ).toBeTruthy();
    expect(screen.getByText("signature mismatch")).toBeTruthy();
    fireEvent.click(button("Retry"));
    await waitFor(() => {
      expect(calls(fake)).toContain("update.download");
    });
  });

  it("reacts to update.ready", async () => {
    const { fake, setStatus } = mount();
    await screen.findByText("1.0.0");
    expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull();
    act(() => {
      setStatus({ ...IDLE, state: "staged", stagedVersion: "1.2.0" });
      fake.emitUpdate({ name: "update.ready", payload: { version: "1.2.0" } });
    });
    expect(
      await screen.findByRole("button", { name: "Restart now" }),
    ).toBeTruthy();
  });

  it("an update that reports a problem offers the rollback", async () => {
    const { fake } = mount();
    await screen.findByText("1.0.0");
    act(() => {
      fake.emitUpdate({
        name: "update.applied",
        payload: { version: "1.2.0", healthy: false },
      });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Roll back" }));
    await waitFor(() => {
      expect(calls(fake)).toContain("update.rollback");
    });
  });

  it("uses lifted updateState without duplicating update.status or onUpdateEvent listeners (AUDIT-25)", async () => {
    const fake = makeShellFake([]);
    fake.on("autostart.status", () => ({ enabled: false }));
    const onUpdateSpy = vi.spyOn(fake.host, "onUpdateEvent");
    const rollback = vi.fn(() => Promise.resolve());
    const noop = vi.fn(() => Promise.resolve());
    const lifted: UseUpdate = {
      status: { ...IDLE, state: "idle" },
      progress: null,
      busy: false,
      note: UNHEALTHY_UPDATE_NOTE,
      unhealthy: true,
      check: noop,
      download: noop,
      later: noop,
      restart: noop,
      rollback,
    };

    render(
      <GeneralPane
        host={fake.host}
        settings={fake.settings}
        appearance={resolveAppearance(fake.settings)}
        update={vi.fn()}
        flushEditor={vi.fn(() => Promise.resolve())}
        updateState={lifted}
      />,
    );

    const btn = await screen.findByRole("button", { name: "Roll back" });
    expect(screen.getByText(new RegExp(UNHEALTHY_UPDATE_NOTE))).toBeTruthy();
    fireEvent.click(btn);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(calls(fake)).not.toContain("update.status");
    expect(onUpdateSpy).not.toHaveBeenCalled();
  });
});
