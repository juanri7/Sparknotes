/**
 * S13, Settings → Data and storage: export (task 21, CAP-16 / FR-36). Exports
 * all notes in the documented open format (`neutron/EXPORT-FORMAT.md`): one
 * Markdown file with YAML frontmatter per note, plus `manifest.json` for app
 * data. Secrets are never exported. Stable has no import.
 *
 * The folder is typed, not picked: there is no dialog plugin (H20). While an
 * export runs it names how many notes it is writing (the host reports no
 * progress of its own, so there is no bar to fake); when it ends it counts
 * what it wrote, and when it fails it names the cause and one next step.
 */
import { useState } from "react";
import { CommandError } from "@neutron/contracts/lite";
import type { MainHost } from "./host.js";
import { Banner } from "./shell/chrome.js";
import { Section, TextField } from "./shell/pane.js";

interface Props {
  host: MainHost;
}

interface Failure {
  label: string;
  cause: string;
  detail?: string;
}

const plural = (n: number, one: string, many: string): string =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** A cause and exactly one next step, keyed by the error class (AD-12). */
function explain(e: unknown, path: string): Failure {
  const detail = e instanceof Error ? e.message : String(e);
  const base = { ...(detail && { detail }) };
  if (e instanceof CommandError) {
    const err = e.error;
    switch (err.class) {
      case "disk_full":
        return {
          ...base,
          label: "The disk is full.",
          cause: "Free some space, then retry the export.",
        };
      case "io_failed":
        return {
          ...base,
          label: `Couldn't write to ${err.path ?? path}.`,
          cause:
            "Check that the folder exists and that you can write to it, then retry.",
        };
      case "not_found":
        return {
          ...base,
          label: "Couldn't find that folder.",
          cause: "Check the path, then retry.",
        };
      default:
        break;
    }
  }
  return {
    ...base,
    label: "Export didn't finish.",
    cause: "Your notes weren't changed. Retry.",
  };
}

export function ExportView({ host }: Props): React.JSX.Element {
  const [destDir, setDestDir] = useState("");
  const [busy, setBusy] = useState(false);
  /** How many notes the running export is writing. */
  const [writing, setWriting] = useState<number | null>(null);
  const [message, setMessage] = useState<{
    text: string;
    where?: string;
  } | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);

  async function runExport(): Promise<void> {
    const path = destDir.trim();
    if (path === "") return;
    setBusy(true);
    setFailure(null);
    setMessage(null);
    try {
      // The count the export is about to write, so the wait has a number.
      const total = await host
        .invoke("note.count", {})
        .then((c) => c.count)
        .catch(() => null);
      setWriting(total);
      const v = await host.invoke("export.run", { destDir: path });
      setMessage({
        text: `Exported ${plural(v.noteCount, "note", "notes")} (${plural(v.fileCount, "file", "files")}).`,
        where: v.manifestPath,
      });
    } catch (e) {
      setFailure(explain(e, path));
    } finally {
      setWriting(null);
      setBusy(false);
    }
  }

  return (
    <div className="pane">
      <Section
        id="data-export"
        title="Export"
        help={
          <>
            Open format: one Markdown file with YAML frontmatter per note, plus{" "}
            <code>manifest.json</code> for app data. Keys and tokens are never
            exported. See <code>neutron/EXPORT-FORMAT.md</code>.
          </>
        }
      >
        <form
          className="pane-form"
          aria-label="Export"
          onSubmit={(e) => {
            e.preventDefault();
            void runExport();
          }}
        >
          <TextField
            label="Destination folder"
            value={destDir}
            disabled={busy}
            placeholder="Type a folder path"
            onChange={setDestDir}
          />
          <div className="pane-actions pane-actions-start">
            <button
              type="submit"
              className="shell-button-primary"
              disabled={busy || destDir.trim() === ""}
            >
              {busy ? "Exporting…" : "Export all notes"}
            </button>
          </div>
        </form>
        {busy && (
          <p className="pane-note" role="status">
            {writing !== null
              ? `Exporting ${plural(writing, "note", "notes")}…`
              : "Exporting…"}
          </p>
        )}
      </Section>

      {message && (
        <p className="pane-result" role="status">
          <strong>{message.text}</strong>
          {message.where && <code>{message.where}</code>}
        </p>
      )}
      {failure && (
        <Banner
          alert
          label={failure.label}
          cause={failure.cause}
          {...(failure.detail && { detail: failure.detail })}
          action={{
            label: "Retry",
            disabled: busy || destDir.trim() === "",
            run: () => {
              void runExport();
            },
          }}
        />
      )}
    </div>
  );
}
