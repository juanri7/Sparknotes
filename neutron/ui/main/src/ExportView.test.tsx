// @vitest-environment jsdom
/**
 * Settings → Data and storage: export (task 21, CAP-16; S13). Stable has no import.
 * The folder is typed (there is no dialog plugin). While an export runs it
 * says how many notes it is writing; when it ends it counts what it wrote;
 * when it fails it names the cause and one next step, and Retry runs it again.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CommandError } from "@neutron/contracts";
import { ExportView } from "./ExportView.js";
import { makeShellFake, note } from "./shell/testHost.js";

afterEach(cleanup);

const NOTES = [note(1, "One", "a"), note(2, "Two", "b"), note(3, "Three", "c")];

function mount() {
  const fake = makeShellFake(NOTES);
  render(<ExportView host={fake.host} />);
  return fake;
}

const type = (label: string, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
const button = (name: string) => screen.getByRole("button", { name });

describe("export", () => {
  it("waits for a folder: there is nothing to run until one is typed", () => {
    mount();
    expect(button("Export all notes").hasAttribute("disabled")).toBe(true);
    type("Destination folder", "   ");
    expect(button("Export all notes").hasAttribute("disabled")).toBe(true);
    type("Destination folder", "/backup/neutron");
    expect(button("Export all notes").hasAttribute("disabled")).toBe(false);
  });

  it("names how many notes it is writing, then counts what it wrote", async () => {
    const fake = mount();
    let finish: (v: unknown) => void = () => {};
    fake.on(
      "export.run",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    type("Destination folder", " /backup/neutron ");
    fireEvent.click(button("Export all notes"));

    expect(await screen.findByText("Exporting 3 notes…")).toBeTruthy();
    // Nothing else can start while it runs.
    expect(button("Exporting…").hasAttribute("disabled")).toBe(true);
    expect(fake.of("export.run")).toEqual([{ destDir: "/backup/neutron" }]);

    finish({
      manifestPath: "/backup/neutron/manifest.json",
      noteCount: 3,
      fileCount: 4,
    });
    expect(await screen.findByText("Exported 3 notes (4 files).")).toBeTruthy();
    expect(screen.getByText("/backup/neutron/manifest.json")).toBeTruthy();
    expect(screen.queryByText("Exporting 3 notes…")).toBeNull();
    expect(button("Export all notes").hasAttribute("disabled")).toBe(false);
  });

  it("says one note when there is one", async () => {
    const fake = mount();
    fake.on("export.run", () => ({
      manifestPath: "/x/manifest.json",
      noteCount: 1,
      fileCount: 2,
    }));
    type("Destination folder", "/x");
    fireEvent.click(button("Export all notes"));
    expect(await screen.findByText("Exported 1 note (2 files).")).toBeTruthy();
  });

  it("a folder it can't write to: the cause, one next step, and Retry runs it again", async () => {
    const fake = mount();
    let attempts = 0;
    fake.on("export.run", () => {
      attempts += 1;
      if (attempts === 1) {
        throw new CommandError({
          class: "io_failed",
          op: "export.run",
          path: "/locked",
          message: "EACCES: permission denied",
        });
      }
      return {
        manifestPath: "/locked/manifest.json",
        noteCount: 3,
        fileCount: 4,
      };
    });
    type("Destination folder", "/locked");
    fireEvent.click(button("Export all notes"));

    expect(await screen.findByText("Couldn't write to /locked.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Check that the folder exists and that you can write to it, then retry.",
    );
    // The raw text is there, behind Details.
    expect(screen.getByText(/EACCES: permission denied/)).toBeTruthy();

    fireEvent.click(button("Retry"));
    expect(await screen.findByText("Exported 3 notes (4 files).")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(attempts).toBe(2);
  });

  it("a full disk says so", async () => {
    const fake = mount();
    fake.on("export.run", () => {
      throw new CommandError({ class: "disk_full" });
    });
    type("Destination folder", "/d");
    fireEvent.click(button("Export all notes"));
    expect(await screen.findByText("The disk is full.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Free some space, then retry the export.",
    );
  });

  it("anything else still names a next step and says the notes weren't changed", async () => {
    const fake = mount();
    fake.on("export.run", () => {
      throw new Error("boom");
    });
    type("Destination folder", "/d");
    fireEvent.click(button("Export all notes"));
    expect(await screen.findByText("Export didn't finish.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Your notes weren't changed. Retry.",
    );
  });

  it("AUDIT-32: editing Destination folder after failure retries with the current path", async () => {
    const fake = mount();
    fake.on("export.run", (r: { destDir: string }) => {
      if (r.destDir === "/locked") {
        throw new CommandError({
          class: "io_failed",
          op: "export.run",
          path: "/locked",
          message: "EACCES",
        });
      }
      return {
        manifestPath: `${r.destDir}/manifest.json`,
        noteCount: 3,
        fileCount: 4,
      };
    });
    type("Destination folder", "/locked");
    fireEvent.click(button("Export all notes"));
    expect(await screen.findByText("Couldn't write to /locked.")).toBeTruthy();

    type("Destination folder", "/writable");
    fireEvent.click(button("Retry"));
    expect(await screen.findByText("Exported 3 notes (4 files).")).toBeTruthy();
    expect(fake.of("export.run")).toEqual([
      { destDir: "/locked" },
      { destDir: "/writable" },
    ]);
  });
});
