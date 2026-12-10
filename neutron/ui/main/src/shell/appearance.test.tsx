// @vitest-environment jsdom
/**
 * Appearance (CAP-19, AD-18): the settings -> attributes mapping, and the
 * settings store that persists a change with `settings.update {rev, patch}`,
 * retries a stale rev, and re-reads on `settings.changed`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { CommandError, type Settings } from "@neutron/contracts";
import {
  applyAppearance,
  resolveAppearance,
  useSettings,
} from "./appearance.js";
import { AppearancePane } from "./AppearancePane.js";
import { defaultSettings, makeShellFake } from "./testHost.js";
import { UNHEALTHY_UPDATE_NOTE, useUpdate } from "./useUpdate.js";

afterEach(cleanup);

describe("resolveAppearance", () => {
  it("a missing appearance is the design default", () => {
    const r = resolveAppearance({});
    expect(r.textStep.name).toBe("M");
    expect([r.density, r.theme, r.motion]).toEqual([
      "comfortable",
      "light",
      "system",
    ]);
    expect(resolveAppearance(null)).toEqual(r);
  });

  it("reads each saved field, and clamps a step out of range", () => {
    const r = resolveAppearance({
      appearance: { textStep: 9, density: "compact", theme: "system" },
      motion: "reduced",
    });
    expect(r.textStep.name).toBe("XL");
    expect([r.density, r.theme, r.motion]).toEqual([
      "compact",
      "system",
      "reduced",
    ]);
  });
});

describe("applyAppearance", () => {
  it("sets the five attributes the tokens and motion read", () => {
    const root = document.createElement("html");
    applyAppearance(
      root,
      resolveAppearance({
        appearance: { textStep: 1, density: "compact", theme: "dark" },
        motion: "reduced",
      }),
    );
    expect(root.dataset).toMatchObject({
      textStep: "xs",
      density: "compact",
      theme: "dark",
      skin: "gallery",
      motion: "reduced",
    });
  });

  it("paints Gallery even when beta stored Tally's Instrument skin (stable is Mur only)", () => {
    const root = document.createElement("html");
    root.dataset.skin = "instrument";
    applyAppearance(
      root,
      resolveAppearance({ appearance: { skin: "instrument" } }),
    );
    expect(root.dataset.skin).toBe("gallery");
  });

  it("leaves an attribute alone when it already has the value", () => {
    const root = document.createElement("html");
    const r = resolveAppearance({});
    applyAppearance(root, r);
    const seen: string[] = [];
    const watch = new MutationObserver((records) => {
      for (const m of records) seen.push(m.attributeName ?? "");
    });
    watch.observe(root, { attributes: true });
    applyAppearance(root, r);
    expect(watch.takeRecords()).toEqual([]);
    expect(seen).toEqual([]);
  });
});

describe("useSettings", () => {
  it("reads settings on mount", async () => {
    const fake = makeShellFake();
    const { result } = renderHook(() => useSettings(fake.host));
    expect(result.current.settings).toBeNull();
    await waitFor(() => {
      expect(result.current.settings?.rev).toBe(3);
    });
  });

  it("applies a patch at once and writes {rev, patch}", async () => {
    const fake = makeShellFake();
    const { result } = renderHook(() => useSettings(fake.host));
    await waitFor(() => {
      expect(result.current.settings).not.toBeNull();
    });

    let done: Promise<void> = Promise.resolve();
    act(() => {
      done = result.current.update({ appearance: { textStep: 2 } });
    });
    // Before the host has answered: already the new step.
    expect(result.current.settings?.appearance?.textStep).toBe(2);
    await act(async () => {
      await done;
    });

    expect(fake.of("settings.update")).toEqual([
      { rev: 3, patch: { appearance: { textStep: 2 } } },
    ]);
    expect(result.current.settings?.rev).toBe(4);
    // A patch merges field by field: the other fields are untouched.
    expect(result.current.settings?.appearance).toMatchObject({
      textStep: 2,
      density: "comfortable",
      theme: "light",
    });
  });

  it("re-reads and retries once when the rev is stale", async () => {
    const fake = makeShellFake();
    const { result } = renderHook(() => useSettings(fake.host));
    await waitFor(() => {
      expect(result.current.settings).not.toBeNull();
    });
    // hotkey.rebind moved the rev behind our back.
    fake.bumpRev();
    fake.bumpRev();

    await act(async () => {
      await result.current.update({ appearance: { theme: "dark" } });
    });

    const writes = fake.of("settings.update") as { rev: number }[];
    expect(writes.map((w) => w.rev)).toEqual([3, 5]);
    expect(fake.settings.appearance?.theme).toBe("dark");
    expect(result.current.settings?.rev).toBe(6);
    expect(result.current.settings?.appearance?.theme).toBe("dark");
  });

  it("serialises quick changes, each with the latest rev", async () => {
    const fake = makeShellFake();
    const { result } = renderHook(() => useSettings(fake.host));
    await waitFor(() => {
      expect(result.current.settings).not.toBeNull();
    });

    await act(async () => {
      void result.current.update({ appearance: { textStep: 2 } });
      void result.current.update({ appearance: { textStep: 1 } });
      await result.current.update({ appearance: { density: "compact" } });
    });

    const writes = fake.of("settings.update") as { rev: number }[];
    expect(writes.map((w) => w.rev)).toEqual([3, 4, 5]);
    expect(result.current.settings?.appearance).toMatchObject({
      textStep: 1,
      density: "compact",
    });
  });

  it("goes back to the host's copy and says so when a write is refused", async () => {
    const fake = makeShellFake();
    const onError = vi.fn();
    const { result } = renderHook(() => useSettings(fake.host, onError));
    await waitFor(() => {
      expect(result.current.settings).not.toBeNull();
    });
    fake.failNextUpdate(
      new CommandError({ class: "io_failed", op: "settings.io" }),
    );

    await act(async () => {
      await result.current.update({ appearance: { textStep: 5 } });
    });

    expect(onError).toHaveBeenCalledWith("write", expect.any(CommandError));
    expect(result.current.settings?.appearance?.textStep).toBe(3);
  });

  it("re-reads when the rev moves for another reason", async () => {
    const fake = makeShellFake();
    const { result } = renderHook(() => useSettings(fake.host));
    await waitFor(() => {
      expect(result.current.settings).not.toBeNull();
    });

    // Another writer changes the theme; the host announces the new rev.
    fake.settings = {
      ...defaultSettings(),
      rev: 9,
      appearance: { ...defaultSettings().appearance, theme: "dark" },
    };
    act(() => {
      fake.emitSettings(9);
    });

    await waitFor(() => {
      expect(result.current.settings?.appearance?.theme).toBe("dark");
    });
    expect(result.current.settings?.rev).toBe(9);
  });

  it("AUDIT-30: ignores out-of-order settings.get responses with a lower rev", async () => {
    const fake = makeShellFake();
    const pendingGets: Array<(s: Settings) => void> = [];
    const baseInvoke = fake.host.invoke.bind(fake.host);
    (fake.host as { invoke: unknown }).invoke = (
      command: string,
      request: unknown,
    ) => {
      if (command === "settings.get") {
        fake.calls.push({ command, request });
        return new Promise<Settings>((resolve) => {
          pendingGets.push(resolve);
        });
      }
      return (baseInvoke as (c: string, r: unknown) => Promise<unknown>)(
        command,
        request,
      );
    };

    const { result } = renderHook(() => useSettings(fake.host));
    expect(pendingGets).toHaveLength(1);

    // Emit rev 5 while initial read (which will return rev 3) is still in flight.
    act(() => {
      fake.emitSettings(5);
    });
    expect(pendingGets).toHaveLength(2);

    // Newer rev 5 arrives first.
    await act(async () => {
      pendingGets[1]?.({
        ...defaultSettings(),
        rev: 5,
        appearance: { ...defaultSettings().appearance, theme: "dark" },
      });
      await Promise.resolve();
    });
    expect(result.current.settings?.rev).toBe(5);
    expect(result.current.settings?.appearance?.theme).toBe("dark");

    // Stale rev 3 resolves late: must be ignored, never reverting rev or theme.
    await act(async () => {
      pendingGets[0]?.({
        ...defaultSettings(),
        rev: 3,
        appearance: { ...defaultSettings().appearance, theme: "light" },
      });
      await Promise.resolve();
    });
    expect(result.current.settings?.rev).toBe(5);
    expect(result.current.settings?.appearance?.theme).toBe("dark");
  });

  it("AUDIT-30: skips redundant settings.get on <= rev and during local writes, and re-reads if an external higher rev arrived", async () => {
    const fake = makeShellFake();
    const { result } = renderHook(() => useSettings(fake.host));
    await waitFor(() => {
      expect(result.current.settings?.rev).toBe(3);
    });
    const getsAfterMount = fake.of("settings.get").length;
    expect(getsAfterMount).toBe(1);

    // Lower or equal rev announcements never trigger settings.get.
    act(() => {
      fake.emitSettings(2);
      fake.emitSettings(3);
    });
    await act(() => Promise.resolve());
    expect(fake.of("settings.get")).toHaveLength(1);

    // Own write emits settings.changed(4) while in flight: must NOT trigger a redundant settings.get.
    await act(async () => {
      await result.current.update({ appearance: { theme: "dark" } });
    });
    expect(result.current.settings?.rev).toBe(4);
    expect(fake.of("settings.get")).toHaveLength(1);

    // If an external writer bumps rev to 6 while our write to rev 5 is in flight,
    // settings.get is deferred until pending writes settle and then catches up to rev 6.
    let finishUpdate: (s: Settings) => void = () => {};
    const baseInvoke = fake.host.invoke.bind(fake.host);
    (fake.host as { invoke: unknown }).invoke = (
      command: string,
      request: unknown,
    ) => {
      if (command === "settings.update") {
        fake.calls.push({ command, request });
        return new Promise<Settings>((resolve) => {
          finishUpdate = resolve;
        });
      }
      return (baseInvoke as (c: string, r: unknown) => Promise<unknown>)(
        command,
        request,
      );
    };

    let writeDone: Promise<void> = Promise.resolve();
    act(() => {
      writeDone = result.current.update({ appearance: { textStep: 2 } });
    });
    await waitFor(() => {
      expect(fake.of("settings.update")).toHaveLength(2);
    });
    // External writer moves host to rev 6 while our write is in flight.
    fake.settings = {
      ...defaultSettings(),
      rev: 6,
      appearance: { ...defaultSettings().appearance, theme: "system" },
    };
    act(() => {
      fake.emitSettings(6);
    });
    // Still deferred while write is in flight.
    expect(fake.of("settings.get")).toHaveLength(1);

    await act(async () => {
      finishUpdate({
        ...defaultSettings(),
        rev: 5,
        appearance: { ...defaultSettings().appearance, textStep: 2 },
      });
      await writeDone;
    });
    await waitFor(() => {
      expect(result.current.settings?.rev).toBe(6);
    });
    expect(result.current.settings?.appearance?.theme).toBe("system");
    expect(fake.of("settings.get")).toHaveLength(2);
  });
});

describe("AUDIT-35: AppearancePane Mod+0 guards and listener stability", () => {
  it("ignores defaultPrevented, composing, AltGr+0, and Shift+Mod+0, and does not churn window listener", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    try {
      const appearance = resolveAppearance({ appearance: { textStep: 5 } });
      const firstUpdate = vi.fn();
      const { rerender, unmount } = render(
        <AppearancePane appearance={appearance} update={firstUpdate} />,
      );
      const keydownAdds = () =>
        addSpy.mock.calls.filter(([type]) => type === "keydown").length;
      const keydownRemoves = () =>
        removeSpy.mock.calls.filter(([type]) => type === "keydown").length;
      expect(keydownAdds()).toBe(1);
      expect(keydownRemoves()).toBe(0);

      // Re-rendering with a new inline callback must not churn the listener.
      const secondUpdate = vi.fn();
      rerender(
        <AppearancePane appearance={appearance} update={secondUpdate} />,
      );
      expect(keydownAdds()).toBe(1);
      expect(keydownRemoves()).toBe(0);

      // AltGr+0 (Ctrl+Alt+0), Mod+Shift+0, composing, and defaultPrevented are ignored.
      fireEvent.keyDown(window, { key: "0", ctrlKey: true, altKey: true });
      fireEvent.keyDown(window, { key: "0", ctrlKey: true, shiftKey: true });
      fireEvent.keyDown(window, {
        key: "0",
        ctrlKey: true,
        isComposing: true,
      });
      const prevented = new KeyboardEvent("keydown", {
        key: "0",
        ctrlKey: true,
        cancelable: true,
      });
      prevented.preventDefault();
      window.dispatchEvent(prevented);
      expect(firstUpdate).not.toHaveBeenCalled();
      expect(secondUpdate).not.toHaveBeenCalled();

      // Plain Mod+0 invokes the latest update ref.
      fireEvent.keyDown(window, { key: "0", ctrlKey: true });
      expect(firstUpdate).not.toHaveBeenCalled();
      expect(secondUpdate).toHaveBeenCalledWith({
        appearance: { textStep: 3 },
      });

      unmount();
      expect(keydownRemoves()).toBe(1);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});

describe("AUDIT-25: useUpdate progress and lifted subscriptions", () => {
  const IDLE = {
    state: "idle",
    currentVersion: "1.0.0",
    busyLeaseCount: 0,
    enrichBusy: false,
    rollbackAvailable: false,
  };

  it("updates progress locally on update.progress without calling update.status", async () => {
    const fake = makeShellFake();
    fake.on("update.status", () => ({
      ...IDLE,
      state: "available",
      latestVersion: "1.2.0",
    }));
    const { result } = renderHook(() => useUpdate(fake.host));
    await waitFor(() => {
      expect(result.current.status?.state).toBe("available");
    });
    expect(fake.of("update.status")).toHaveLength(1);

    act(() => {
      for (const p of [0.1, 0.25, 0.5, 0.75, 0.95]) {
        fake.emitUpdate({
          name: "update.progress",
          payload: { version: "1.2.0", progress: p },
        });
      }
    });
    await act(() => Promise.resolve());

    expect(result.current.progress).toBe(0.95);
    expect(result.current.status?.state).toBe("downloading");
    // Zero extra update.status IPCs across all 5 progress events.
    expect(fake.of("update.status")).toHaveLength(1);
  });

  it("supports lifted useUpdate and subscribe:false without double-subscribing or dropping unhealthy rollback", async () => {
    const fake = makeShellFake();
    fake.on("update.status", () => IDLE);
    const onUpdateSpy = vi.spyOn(fake.host, "onUpdateEvent");

    const root = renderHook(() => useUpdate(fake.host));
    await waitFor(() => {
      expect(root.result.current.status?.currentVersion).toBe("1.0.0");
    });
    expect(onUpdateSpy).toHaveBeenCalledTimes(1);

    // Unhealthy update.applied arrives before GeneralPane mounts.
    act(() => {
      fake.emitUpdate({
        name: "update.applied",
        payload: { version: "1.2.0", healthy: false },
      });
    });
    expect(root.result.current.unhealthy).toBe(true);
    expect(root.result.current.note).toBe(UNHEALTHY_UPDATE_NOTE);

    // Consumer passing `lifted` opens zero extra subscriptions or status polls.
    const statusCallsBefore = fake.of("update.status").length;
    const child = renderHook(() =>
      useUpdate(fake.host, undefined, { lifted: root.result.current }),
    );
    expect(child.result.current.unhealthy).toBe(true);
    expect(child.result.current.note).toBe(UNHEALTHY_UPDATE_NOTE);
    expect(onUpdateSpy).toHaveBeenCalledTimes(1);
    expect(fake.of("update.status")).toHaveLength(statusCallsBefore);

    // Consumer passing `subscribe: false` + `initialUnhealthy` also opens zero extra subscriptions.
    const forwarded = renderHook(() =>
      useUpdate(fake.host, undefined, {
        subscribe: false,
        initialUnhealthy: true,
        event: {
          name: "update.progress",
          payload: { version: "1.2.0", progress: 0.6 },
        },
      }),
    );
    expect(onUpdateSpy).toHaveBeenCalledTimes(1);
    expect(forwarded.result.current.unhealthy).toBe(true);
    expect(forwarded.result.current.progress).toBe(0.6);
  });
});
