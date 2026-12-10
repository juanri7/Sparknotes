// @vitest-environment jsdom
/**
 * The capture entry's real composition: the real view over the real
 * transport (`createCaptureInvoke`), with only Tauri's `invoke` faked.
 *
 * The host reports failure as `{ ok: false, error }`, not a rejection. The
 * view clears the field and plays the moment on any resolved `capture.save`,
 * so a transport that drops the result turns a failed save into silent data
 * loss. The view's own tests reject from the fake host and cannot see that.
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
import { CaptureRoot } from "@neutron/ui-capture";
import type { CaptureHost, CaptureSummonSource } from "@neutron/ui-capture";
import { createBenchMark, isBenchEnabled } from "./capture.js";
import { createCaptureInvoke } from "./capture-transport.js";

afterEach(cleanup);

function setup(saveReply: unknown) {
  const handlers: string[] = [];
  let summoned:
    | ((source: CaptureSummonSource, seq: number | undefined) => void)
    | undefined;
  const host: CaptureHost = {
    invoke: createCaptureInvoke((command) => {
      handlers.push(command);
      if (command === "capture_save") return Promise.resolve(saveReply);
      if (command === "capture_tuck") {
        return Promise.resolve({ ok: true, value: { tucked: true } });
      }
      // settings.get / app.platform fail: the view keeps its defaults.
      return Promise.resolve({ ok: false, error: { class: "io_failed" } });
    }),
    onSummoned: (handler) => {
      summoned = handler;
      return () => {
        summoned = undefined;
      };
    },
    onSettingsChanged: () => () => {},
    setSize: () => {},
    benchMark: () => {},
  };
  render(<CaptureRoot host={host} />);
  act(() => {
    summoned?.("hotkey", 1);
  });
  const box = screen.getByLabelText<HTMLTextAreaElement>("Capture note");
  fireEvent.change(box, { target: { value: "important" } });
  fireEvent.keyDown(box, { key: "Enter", metaKey: true });
  return { handlers };
}

describe("capture save over the real transport", () => {
  it("a failed save ({ ok: false }) keeps the draft and the window open", async () => {
    const { handlers } = setup({
      ok: false,
      error: { class: "io_failed", op: "store.save", message: "disk full" },
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Your text is still here/);
    expect(
      screen.getByLabelText<HTMLTextAreaElement>("Capture note").value,
    ).toBe("important");
    expect(screen.queryByText("Saved")).toBeNull();
    expect(handlers).not.toContain("capture_tuck");
  });

  it("a durable ack plays the moment with the lifetime number, holding focus", async () => {
    const { handlers } = setup({
      ok: true,
      value: {
        note: { id: "01N8NVQRWG03W400K0YRW0PTWJ", rev: 1, body: "important" },
        captureNumber: 143,
      },
    });
    await waitFor(() => {
      expect(screen.getByText(/N° 0143/)).toBeTruthy();
    });
    expect(handlers).not.toContain("capture_tuck");
  });

  it("AUDIT-08: late ack from save #1 never hides save #2's { ok: false } failure over the real transport", async () => {
    const handlers: string[] = [];
    const saveQueue: Array<(reply: unknown) => void> = [];
    let summoned:
      | ((source: CaptureSummonSource, seq: number | undefined) => void)
      | undefined;
    const host: CaptureHost = {
      invoke: createCaptureInvoke((command) => {
        handlers.push(command);
        if (command === "capture_save") {
          return new Promise((resolve) => {
            saveQueue.push(resolve);
          });
        }
        if (command === "capture_tuck") {
          return Promise.resolve({ ok: true, value: { tucked: true } });
        }
        return Promise.resolve({ ok: false, error: { class: "io_failed" } });
      }),
      onSummoned: (handler) => {
        summoned = handler;
        return () => {
          summoned = undefined;
        };
      },
      onSettingsChanged: () => () => {},
      setSize: () => {},
    };
    render(<CaptureRoot host={host} />);
    act(() => {
      summoned?.("hotkey", 1);
    });

    const box = screen.getByLabelText<HTMLTextAreaElement>("Capture note");
    fireEvent.change(box, { target: { value: "note 1" } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    fireEvent.keyDown(box, { key: "Escape" });
    const tucksAfterEsc = handlers.filter((h) => h === "capture_tuck").length;

    act(() => {
      summoned?.("hotkey", 2);
    });
    fireEvent.change(box, { target: { value: "note 2" } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(saveQueue).toHaveLength(2);

    // Save #1 succeeds late while save #2 is in flight; save #2 fails.
    await act(async () => {
      saveQueue[0]?.({
        ok: true,
        value: {
          note: { id: "01N8NVQRWG03W400K0YRW0PTWJ", rev: 1, body: "note 1" },
          captureNumber: 143,
        },
      });
      await Promise.resolve();
    });
    expect(screen.queryByText("Saved")).toBeNull();

    await act(async () => {
      saveQueue[1]?.({
        ok: false,
        error: { class: "io_failed", op: "store.save", message: "disk full" },
      });
      await Promise.resolve();
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Your text is still here/);
    expect(box.value).toBe("note 2");
    expect(screen.queryByText("Saved")).toBeNull();
    expect(screen.queryByText("Saved.")).toBeNull();
    expect(handlers.filter((h) => h === "capture_tuck")).toHaveLength(
      tucksAfterEsc,
    );
  });

  it("AUDIT-21: benchMark is a no-op when bench is disabled and never spams invoke('bench_marker')", () => {
    expect(isBenchEnabled({ location: { search: "" } }, {})).toBe(false);
    expect(
      isBenchEnabled({ __NEUTRON_BENCH__: true, location: { search: "" } }, {}),
    ).toBe(true);
    expect(isBenchEnabled({ location: { search: "?bench=1" } }, {})).toBe(true);
    expect(
      isBenchEnabled({ location: { search: "" } }, { VITE_BENCH_MARKERS: "1" }),
    ).toBe(true);

    const benchInvoke = vi.fn<(event: string) => Promise<unknown>>(() =>
      Promise.resolve(undefined),
    );
    let summoned:
      | ((source: CaptureSummonSource, seq: number | undefined) => void)
      | undefined;
    const host: CaptureHost = {
      invoke: createCaptureInvoke(() =>
        Promise.resolve({ ok: false, error: { class: "io_failed" } }),
      ),
      onSummoned: (handler) => {
        summoned = handler;
        return () => {
          summoned = undefined;
        };
      },
      onSettingsChanged: () => () => {},
      setSize: () => {},
      benchMark: createBenchMark(
        isBenchEnabled({ location: { search: "" } }, {}),
        benchInvoke,
      ),
    };
    render(<CaptureRoot host={host} />);
    act(() => {
      summoned?.("hotkey", 1);
    });
    const box = screen.getByLabelText<HTMLTextAreaElement>("Capture note");
    for (const ch of "hello world") {
      fireEvent.change(box, { target: { value: box.value + ch } });
    }
    expect(benchInvoke).not.toHaveBeenCalled();

    // When bench IS explicitly enabled, markers are dispatched.
    const enabledMark = createBenchMark(true, benchInvoke);
    expect(enabledMark).toBeTypeOf("function");
    enabledMark?.("input_1");
    expect(benchInvoke).toHaveBeenCalledWith("input_1");
  });
});
