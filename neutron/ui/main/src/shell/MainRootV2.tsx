/**
 * The main-window shell (ui-rebuild.md steps 4 and 5): icon rail, header,
 * list | reader pane stack, key-hint footer, toast and banner, and the
 * settings frame. It is the only main window: the old `MainRoot` is gone.
 *
 * Owns the view state (destination, selection, search, focus requests); the
 * host owns everything durable (AD-3). Appearance is read from settings and
 * set on <html> here, so a change shows on the next frame and persists through
 * `settings.update` (CAP-19, AD-18). Actions and every settings
 * pane are Gallery views (`panes.css`) that keep the old views' logic.
 *
 * First run (S16-S17) takes the whole window while `onboardingCompletedAt` is
 * absent; Settings > General replays it.
 *
 * Keys come from one registry (`commands.ts`), which also feeds the command
 * palette (S5, `Mod+K`) and the footer hints. Delete is soft (H17): no
 * confirmation, a toast with Undo, and `Mod+Z` brings the note back.
 *
 * Updates have no banner: an available or downloaded update puts a dot on
 * the Settings button and a row in the tray; Download and Restart live in
 * Settings → General (`useUpdate`). Later quiets the dot for that version.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  HotkeyBinding,
  Note,
  NoteColor,
  PlatformInfo,
} from "@neutron/contracts";
import {
  COLLECTIONS,
  LookProvider,
  applyAccent,
  points,
  progress,
  roman,
  type MurState,
} from "@neutron/ui-companion";
import type { HotkeyStatus, ShellHost } from "../host.js";
import { isTextField } from "../keymap.js";
import { useNotes } from "../notes.js";
import { ActionsView, type ActionsViewState } from "../ActionsView.js";
import { CompanionView, type CompanionTab } from "../CompanionView.js";
import { EditionDialog } from "../companion/EditionDialog.js";
import { UnlockCard } from "../companion/UnlockCard.js";
import { levelNow, useCompanionStats } from "../companion/useCompanionStats.js";
import { wear } from "../companion/useTryOn.js";
import { useUnlockCard } from "../companion/useUnlockCard.js";
import {
  applyAppearance,
  resolveAppearance,
  useSettings,
  type SettingsPatch,
} from "./appearance.js";
import {
  Banner,
  Footer,
  Header,
  NewCaptureButton,
  Rail,
  SearchField,
  Toast,
  hotkeyLabel,
  keyLabel,
  type Dest,
  type Hint,
  type ToastState,
} from "./chrome.js";
import {
  CHORD_MS,
  COMMANDS,
  PALETTE_HINTS,
  ariaShortcut,
  hintFor,
  inboxHints,
  keycaps,
  type CommandId,
} from "./commands.js";
import { COLORS, ColorChips, noteColor, type ReaderColor } from "./colors.js";
import type { RelationTarget } from "../editor/mentions.js";
import { EmptyState } from "./EmptyState.js";
import { FirstRun } from "./FirstRun.js";
import { dayOf, rowText } from "./format.js";
import { InboxList, ListSkeleton } from "./InboxList.js";
import { regionOf, resolveShellKey, type ShellAction } from "./keys.js";
import { Palette, type PaletteEntry } from "./Palette.js";
import { Reader } from "./Reader.js";
import { RelationView } from "./RelationView.js";
import {
  SETTINGS_PANES,
  SettingsFrame,
  type SettingsPane,
} from "./SettingsFrame.js";
import { createActionSounds } from "./sound.js";
import { useUpdate, type UseUpdate } from "./useUpdate.js";

const TITLES: Record<Dest, string> = {
  inbox: "Inbox",
  actions: "Actions",
  companion: "Companion",
  settings: "Settings",
};

/** What `Mod+Z` can take back, newest last. Typing in the editor ends the chance. */
type Undo =
  | { kind: "delete"; noteId: string; title: string }
  | { kind: "done"; noteId: string; actionId: string; text: string }
  /** Remove, Clear or Find in the Reader: `run` takes the change back. */
  | { kind: "actions"; noteId: string; run: () => void };

/** Deletes in a row each stay undoable, up to this many. */
const UNDO_DEPTH = 20;

/** The rail's dot while an update waits. */
const UPDATE_DOT = { settings: "update available" } as const;
const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Shift",
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
]);

type FocusTarget = "list" | "editor" | "search" | "settings";

const EMPTY_PALETTE_COMMANDS: readonly PaletteEntry[] = [];
const EMPTY_PALETTE_SETTINGS: readonly {
  id: string;
  label: string;
  run: () => void;
}[] = [];

/** A note's name in captions and toasts: its title, or its first line (captures have no title). */
function clip(name: string): string {
  return name.length > 40 ? `${name.slice(0, 39).trimEnd()}…` : name;
}

interface Props {
  host: ShellHost;
}

export function MainRootV2({ host }: Props): React.JSX.Element {
  const { platform } = host;
  const {
    notes: loadedNotes,
    total: notesTotal,
    resultTotal,
    hasMore,
    loading: notesLoading,
    loadingMore,
    error: notesError,
    query: notesQuery,
    setQuery,
    loadMore,
    refresh: refreshNotes,
    refreshNote,
    getCached,
    cacheNote,
  } = useNotes(host);

  // Wave 2: a color chip filters the loaded notes (paging goes on as the
  // list reaches its end); a color no longer in use stops filtering.
  const [colorFilter, setColorFilter] = useState<NoteColor | null>(null);
  // Actions' grouping and colour filter, kept for the session.
  const [actionsView, setActionsView] = useState<ActionsViewState>({
    groupBy: "due",
    color: null,
  });
  const colorsInUse = useMemo(
    () =>
      COLORS.map((c) => c.key).filter((k) =>
        loadedNotes.some((n) => noteColor(n) === k),
      ),
    [loadedNotes],
  );
  const activeColor =
    colorFilter && colorsInUse.includes(colorFilter) ? colorFilter : null;
  const notes = useMemo(
    () =>
      activeColor
        ? loadedNotes.filter((n) => noteColor(n) === activeColor)
        : loadedNotes,
    [loadedNotes, activeColor],
  );
  const loadedNotesRef = useRef(loadedNotes);
  loadedNotesRef.current = loadedNotes;

  const noteIndexById = useMemo(() => {
    const m = new Map<string, number>();
    notes.forEach((n, i) => {
      m.set(n.id, i);
    });
    return m;
  }, [notes]);
  const noteIndexByIdRef = useRef(noteIndexById);
  noteIndexByIdRef.current = noteIndexById;
  const notesRef = useRef(notes);
  notesRef.current = notes;

  // Day groups the user folded, for the session: `dayOf` keys, as the list
  // groups them. Search results have no headers, so they ignore the folds.
  const [folded, setFolded] = useState<ReadonlySet<number>>(() => new Set());
  const foldedRef = useRef(folded);
  foldedRef.current = folded;
  const ranked = notesQuery !== "";
  /** What the arrows walk: the notes whose day is open. */
  const visibleNotes = useMemo(
    () =>
      ranked || folded.size === 0
        ? notes
        : notes.filter((n) => !folded.has(dayOf(n.createdAt))),
    [notes, folded, ranked],
  );
  const visibleNotesRef = useRef(visibleNotes);
  visibleNotesRef.current = visibleNotes;
  /** Fold an open day, or open a folded one. A selection inside the day moves out in the same update. */
  const toggleDay = useCallback((day: number) => {
    const now = foldedRef.current;
    const next = new Set(now);
    if (now.has(day)) {
      next.delete(day);
      setFolded(next);
      return;
    }
    next.add(day);
    setFolded(next);
    const all = notesRef.current;
    const at =
      selectedIdRef.current === null
        ? -1
        : (noteIndexByIdRef.current.get(selectedIdRef.current) ?? -1);
    const sel = all[at];
    if (!sel || dayOf(sel.createdAt) !== day) return;
    const open = (n: Note) => !next.has(dayOf(n.createdAt));
    const after = all.slice(at + 1).find(open);
    const before = all.slice(0, at).reverse().find(open);
    setSelectedId(after?.id ?? before?.id ?? null);
  }, []);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [toast, setToast] = useState<ToastState | null>(null);
  const toastId = useRef(0);
  const toastDeleteNoteIdRef = useRef<string | null>(null);
  const showToast = useCallback(
    (
      text: string,
      extra?: Pick<ToastState, "action">,
      deleteNoteId: string | null = null,
    ) => {
      toastId.current += 1;
      toastDeleteNoteIdRef.current = deleteNoteId;
      setToast({ id: toastId.current, text, ...extra });
    },
    [],
  );
  const dismissToast = useCallback(() => {
    toastDeleteNoteIdRef.current = null;
    setToast(null);
  }, []);

  // The Edition dialog shows a refused Start itself, so the toast stays quiet
  // while that write is in flight.
  const startWrite = useRef<{ failed: boolean; error: unknown } | null>(null);
  const onSettingsError = useCallback(
    (kind: "read" | "write", e?: unknown) => {
      if (kind === "write" && startWrite.current) {
        startWrite.current.failed = true;
        startWrite.current.error = e;
        return;
      }
      showToast(
        kind === "write"
          ? "Couldn't save that setting."
          : "Couldn't read your settings.",
      );
    },
    [showToast],
  );
  const { settings, update } = useSettings(host, onSettingsError);
  const updateSettings = useCallback(
    (patch: SettingsPatch) => {
      void update(patch);
    },
    [update],
  );

  // Lift live hotkey status and observed summon events to the shell root so
  // startup conflicts are never dropped before Settings → Shortcuts mounts,
  // and rebinds never revert when switching settings tabs.
  const [hotkeyStatus, setHotkeyStatus] = useState<HotkeyStatus | null>(null);
  const [hotkeyHeard, setHotkeyHeard] = useState(false);
  const [liveHotkeys, setLiveHotkeys] = useState<{
    bindings: HotkeyBinding[];
    baseRev: number;
  } | null>(null);
  const settingsRevRef = useRef<number | null>(null);
  settingsRevRef.current = settings?.rev ?? null;

  useEffect(() => {
    const stopStatus = host.onHotkeyStatus((p) => {
      setHotkeyStatus(p);
      if (p.conflicts.length > 0) setHotkeyHeard(false);
      if (p.bindings.length > 0 && settingsRevRef.current !== null) {
        setLiveHotkeys({
          bindings: p.bindings,
          baseRev: settingsRevRef.current,
        });
      }
    });
    const stopHeard = host.onCaptureSummoned((p) => {
      if (p.source === "hotkey") setHotkeyHeard(true);
    });
    return () => {
      stopStatus();
      stopHeard();
    };
  }, [host]);

  const quickKeyRef = useRef<string | undefined>(undefined);

  const onBindingsChanged = useCallback((bindings: HotkeyBinding[]) => {
    const nextQuick = bindings.find((b) => b.action === "capture.quick")?.keys;
    if (nextQuick && quickKeyRef.current && nextQuick !== quickKeyRef.current) {
      setHotkeyHeard(false);
    }
    if (settingsRevRef.current !== null) {
      setLiveHotkeys({ bindings, baseRev: settingsRevRef.current });
    }
    setHotkeyStatus((prev) => {
      if (!prev) return prev;
      const activeKeys = new Set(bindings.map((b) => b.keys));
      const conflicts = prev.conflicts.filter((c) => activeKeys.has(c.binding));
      if (
        prev.bindings === bindings &&
        conflicts.length === prev.conflicts.length
      ) {
        return prev;
      }
      return { bindings, conflicts };
    });
  }, []);

  const effectiveSettings = useMemo(() => {
    if (!settings) return null;
    if (!liveHotkeys || liveHotkeys.baseRev !== settings.rev) return settings;
    return { ...settings, hotkeys: liveHotkeys.bindings };
  }, [settings, liveHotkeys]);
  quickKeyRef.current = effectiveSettings?.hotkeys.find(
    (b) => b.action === "capture.quick",
  )?.keys;

  const appearance = useMemo(() => resolveAppearance(settings), [settings]);
  // Actions' click and chime: one set for the session; it makes no audio
  // until the first sound. Sounds off passes none.
  const actionSounds = useMemo(() => createActionSounds(), []);
  const murLook = settings?.murLook;
  const prestige = settings?.prestige ?? 0;
  const lookValue = useMemo(
    () => ({ ...(murLook && { look: murLook }), prestige }),
    [murLook, prestige],
  );
  // Nothing is applied before settings land: the host's init script already
  // painted the saved appearance, and the defaults would undo it.
  useLayoutEffect(() => {
    if (settings) applyAppearance(document.documentElement, appearance);
  }, [settings, appearance]);
  // Mur's colour is the accent.
  const accentColor = murLook?.color;
  const settingsLoaded = settings !== null;
  useLayoutEffect(() => {
    if (settingsLoaded) applyAccent(document.documentElement, accentColor);
  }, [settingsLoaded, accentColor]);

  // First run: the fresh welcome shows once settings say it hasn't been done.
  // `replay` is Settings -> General walking through it again.
  const [firstRun, setFirstRun] = useState<{ replay: boolean } | null>(null);
  const replayOnboarding = useCallback(() => {
    setFirstRun({ replay: true });
  }, []);
  const gated = useRef(false);
  useEffect(() => {
    if (!settings || gated.current) return;
    gated.current = true;
    if (settings.onboardingCompletedAt) return;
    setFirstRun({ replay: false });
  }, [settings]);

  // `back` is where Esc from Settings returns to.
  const [nav, setNav] = useState<{ dest: Dest; back: Dest }>({
    dest: "inbox",
    back: "inbox",
  });
  const [pane, setPane] = useState<SettingsPane>("general");
  const go = useCallback((dest: Dest) => {
    setNav((n) =>
      dest === "settings" && n.dest !== "settings"
        ? { dest, back: n.dest }
        : { ...n, dest },
    );
  }, []);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  // The Companion's tab lives here so the footer can follow it; it opens on Mur.
  const [companionTab, setCompanionTab] = useState<CompanionTab>("mur");
  const companionCounts = useCompanionStats(host);
  const companionLevel = companionCounts.stats
    ? levelNow(companionCounts.stats, prestige)
    : null;

  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const selectNote = useCallback((id: string | null) => {
    setSelectedId(id);
  }, []);
  // A note the user just brought into view (new, restored, opened from the
  // palette, Actions, or Review) may reach the list a beat after the
  // selection: keep the selection until it does, instead of falling back to
  // the newest note.
  const arriving = useRef<string | null>(null);
  const selectArriving = useCallback((id: string) => {
    arriving.current = id;
    setSelectedId(id);
  }, []);
  const firstNoteIdRef = useRef<string | null>(null);
  firstNoteIdRef.current = notes[0]?.id ?? null;
  // Clear an off-page arriving selection if that note is deleted before it
  // ever lands in `notes`, so `arriving` cannot stay stuck forever.
  useEffect(() => {
    return host.onNoteChanged((p) => {
      // A capture is made now: it opens Today if the user folded it.
      if (p.change === "created") {
        const today = dayOf(new Date().toISOString());
        setFolded((f) => {
          if (!f.has(today)) return f;
          const next = new Set(f);
          next.delete(today);
          return next;
        });
      }
      if (p.change === "deleted") {
        if (arriving.current === p.noteId) {
          arriving.current = null;
          setSelectedId((cur) =>
            cur === p.noteId ? firstNoteIdRef.current : cur,
          );
        }
      }
    });
  }, [host]);
  const [searchText, setSearchText] = useState("");
  const searchTextRef = useRef(searchText);
  searchTextRef.current = searchText;
  const notesQueryRef = useRef(notesQuery);
  notesQueryRef.current = notesQuery;
  const onSearch = useCallback(
    (v: string) => {
      setSearchText(v);
      setQuery(v);
    },
    [setQuery],
  );
  /**
   * Bring a note into the inbox: if the color filter or the active search
   * hides it, clear them; hold the selection via `selectArriving` so the
   * list-sync effect doesn't snap back to `notes[0]` before the note
   * appears in `notes`.
   */
  const navigateToNote = useCallback(
    (id: string) => {
      if (!noteIndexByIdRef.current.has(id)) setColorFilter(null);
      const loaded = loadedNotesRef.current.some((n) => n.id === id);
      if (
        !loaded &&
        (searchTextRef.current !== "" || notesQueryRef.current !== "")
      ) {
        onSearch("");
      }
      go("inbox");
      selectArriving(id);
    },
    [onSearch, go, selectArriving],
  );
  const searchRef = useRef<HTMLInputElement | null>(null);
  const titleRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  /** The reader publishes its autosave flush here: a delete, review, or update restart never loses a draft. */
  const flushRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const flushEditor = useCallback(() => flushRef.current(), []);
  /** The reader publishes "Turn line into action" here; null in Original. */
  const lineActionRef = useRef<(() => void) | null>(null);
  /** The reader publishes "Remove action" (caret on an action's line) and "Clear actions" (one is open) and "Find actions" (only removed ones are left) here. */
  const removeActionRef = useRef<(() => void) | null>(null);
  const clearActionsRef = useRef<(() => void) | null>(null);
  const findActionsRef = useRef<(() => void) | null>(null);
  const onActionAdded = useCallback(() => {
    showToast("Added to Actions.", {
      action: {
        label: "View",
        run: () => {
          go("actions");
        },
      },
    });
  }, [showToast, go]);

  // Lift updater subscription to the root so startup `update.applied` /
  // unhealthy rollback notifications are never missed while Settings → General
  // is unmounted.
  const updateHook = useUpdate(host, flushEditor);
  // Later quiets the Settings dot for the version it was offered (the host
  // forgets the snooze on restart, and so does this).
  const [snoozed, setSnoozed] = useState<string | null>(null);
  const hookLater = updateHook.later;
  const offered = updateHook.status?.latestVersion ?? null;
  const later = useCallback(async () => {
    setSnoozed(offered);
    await hookLater();
  }, [hookLater, offered]);
  const upd = updateHook.status;
  const updateWaiting =
    upd?.state === "staged" ||
    (upd?.state === "available" && upd.latestVersion !== snoozed);
  const updateState = useMemo<UseUpdate>(
    () => ({
      status: updateHook.status,
      progress: updateHook.progress,
      busy: updateHook.busy,
      note: updateHook.note,
      unhealthy: updateHook.unhealthy,
      check: updateHook.check,
      download: updateHook.download,
      later,
      restart: updateHook.restart,
      rollback: updateHook.rollback,
    }),
    [
      updateHook.status,
      updateHook.progress,
      updateHook.busy,
      updateHook.note,
      updateHook.unhealthy,
      updateHook.check,
      updateHook.download,
      later,
      updateHook.restart,
      updateHook.rollback,
    ],
  );

  // Focus requests run after the commit that mounts their target, so a key
  // that changes destination and focuses in one go (Mod+2 from Settings) works.
  const [focusReq, setFocusReq] = useState<{
    target: FocusTarget;
    n: number;
  } | null>(null);
  const focusOn = useCallback((target: FocusTarget) => {
    setFocusReq((r) => ({ target, n: (r?.n ?? 0) + 1 }));
  }, []);

  // Wave 4A: a clicked `#tag` / `@mention` chip shows its relation view in
  // the list pane; Enter there opens the note on that bullet's line.
  const [relation, setRelation] = useState<RelationTarget | null>(null);
  const [jump, setJump] = useState<{
    noteId: string;
    seq: number;
    line?: number;
    lines?: readonly string[];
  } | null>(null);
  const jumpSeq = useRef(0);
  const onJumped = useCallback((seq: number) => {
    setJump((j) => (j?.seq === seq ? null : j));
  }, []);
  const closeRelation = useCallback(() => {
    setRelation(null);
    focusOn("list");
  }, [focusOn]);
  const openFromRelation = useCallback(
    (noteId: string, line: number | null) => {
      navigateToNote(noteId);
      if (line === null) focusOn("editor");
      else setJump({ noteId, line, seq: ++jumpSeq.current });
    },
    [navigateToNote, focusOn],
  );
  // The Actions page opens an action's note on its lines.
  const openAction = useCallback(
    (noteId: string, lines?: readonly string[]) => {
      navigateToNote(noteId);
      if (lines) setJump({ noteId, lines, seq: ++jumpSeq.current });
    },
    [navigateToNote],
  );
  useEffect(() => {
    if (!focusReq) return;
    if (focusReq.target === "editor" && !titleRef.current) {
      // The reader is still loading the note (a new one, one just opened):
      // try again for a few frames.
      let tries = 0;
      let frame = 0;
      const retry = () => {
        titleRef.current?.focus();
        if (!titleRef.current && (tries += 1) < 20) {
          frame = requestAnimationFrame(retry);
        }
      };
      frame = requestAnimationFrame(retry);
      return () => {
        cancelAnimationFrame(frame);
      };
    }
    const el =
      focusReq.target === "list"
        ? listRef.current
        : focusReq.target === "editor"
          ? titleRef.current
          : focusReq.target === "search"
            ? searchRef.current
            : document.querySelector<HTMLElement>(
                '[role="tab"][aria-selected="true"]',
              );
    el?.focus();
    if (focusReq.target === "search") searchRef.current?.select();
  }, [focusReq]);

  // Focus the list once the first page lands, so the keyboard works at once.
  const focused = useRef(false);
  useEffect(() => {
    if (!notesLoading && !focused.current) {
      focused.current = true;
      focusOn("list");
    }
  }, [notesLoading, focusOn]);

  // Selection follows the list: default to the newest note, and move on when
  // the selected note disappears (deleted elsewhere, filtered out). A folded
  // day's notes are not in the walk.
  useEffect(() => {
    if (selectedId && noteIndexById.has(selectedId)) {
      if (arriving.current === selectedId) arriving.current = null;
    } else if (selectedId && arriving.current === selectedId) {
      // On its way into the list.
    } else if (selectedId || visibleNotes.length > 0) {
      setSelectedId(visibleNotes[0]?.id ?? null);
    }
  }, [visibleNotes, noteIndexById, selectedId]);

  // A selected note is never hidden: a capture landing or a jump from Actions
  // or Chat into a folded day opens that day. A search doesn't (its results
  // ignore folds); the note you leave it on opens its day once it ends.
  useEffect(() => {
    if (ranked) return;
    const sel =
      selectedId === null
        ? undefined
        : notes[noteIndexById.get(selectedId) ?? -1];
    const day = sel && dayOf(sel.createdAt);
    if (day !== undefined && folded.has(day)) {
      setFolded((f) => {
        const next = new Set(f);
        next.delete(day);
        return next;
      });
    }
  }, [selectedId, notes, noteIndexById, folded, ranked]);

  /** Mur reacts to what the user did: a transient state, then back to idle. */
  const [flash, setFlash] = useState<MurState | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const murFlash = useCallback((state: MurState, ms: number) => {
    setFlash(state);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => {
      setFlash(null);
    }, ms);
  }, []);
  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    [],
  );

  // Share copies a card of the saved look (never the wardrobe's try-on).
  const share = {
    onCopied: () => {
      showToast("GIF copied. Paste it into Slack, Discord, Teams or an email.");
      murFlash("happy", 700);
    },
  };

  // A save that unlocks something shows a card (wherever you are); the next
  // Edition's dialog opens from that card or from the Collection tab.
  const [editionOpen, setEditionOpen] = useState(false);
  const { card: unlock, dismiss: dismissUnlock } = useUnlockCard(
    companionCounts.stats,
    prestige,
  );
  const editionPts = companionCounts.stats ? points(companionCounts.stats) : 0;
  const editionReady = progress(editionPts, prestige).ready;
  // The dialog only shows while an Edition is ready. When that stops (the host
  // is already ahead, points fell), forget the ask: it must not reopen by
  // itself when the next Edition is ready.
  useEffect(() => {
    if (!editionReady) setEditionOpen(false);
  }, [editionReady]);
  /** Where focus lands when what had it (a card, a button) is gone: the page, or Mur in the rail. */
  const companionHome = useCallback(
    () =>
      document.querySelector<HTMLElement>(".cp") ??
      document.querySelector<HTMLElement>(".shell-rail-mur"),
    [],
  );
  /** The card is about to go: if it has focus, hand it on. */
  const leaveCard = () => {
    if (document.activeElement?.closest(".cp-unlock")) companionHome()?.focus();
    dismissUnlock();
  };
  const startEdition = useCallback(async () => {
    const write = { failed: false, error: undefined as unknown };
    startWrite.current = write;
    try {
      await update({ prestige: prestige + 1 });
    } finally {
      startWrite.current = null;
    }
    if (write.failed) {
      throw write.error instanceof Error
        ? write.error
        : new Error(String(write.error));
    }
    setEditionOpen(false);
    showToast(
      `Edition ${roman(prestige + 2)}. ${COLLECTIONS[prestige + 2] ?? ""} starts now.`,
    );
    murFlash("happy", 700);
  }, [update, prestige, showToast, murFlash]);

  const noteName = useCallback(
    (id: string): string => {
      const n = getCached(id);
      return clip(n ? rowText(n.title, n.body).title : "this note");
    },
    [getCached],
  );

  const [undos, setUndos] = useState<Undo[]>([]);
  const pushUndo = useCallback((u: Undo) => {
    setUndos((s) => [...s.slice(1 - UNDO_DEPTH), u]);
  }, []);
  const dropUndo = useCallback((u: Undo) => {
    setUndos((s) => s.filter((x) => x !== u));
  }, []);
  // The Reader's Removed / Actions cleared / Actions found: the message's Undo
  // and Ctrl+Z take the same entry, so one change is taken back once, and
  // Ctrl+Z still works after the message has left.
  const onReaderToast = useCallback(
    (text: string, run: () => void) => {
      const noteId = selectedIdRef.current;
      const u: Undo | null = noteId ? { kind: "actions", noteId, run } : null;
      if (u) pushUndo(u);
      showToast(text, {
        action: {
          label: "Undo",
          run: () => {
            if (u) dropUndo(u);
            run();
          },
        },
      });
    },
    [showToast, pushUndo, dropUndo],
  );
  const mur: MurState = flash ?? "idle";

  // Delete (H17): the note is only marked, and comes back with Undo. No
  // confirmation. The selection moves to the neighbour first, so the reader
  // never sits on a note that is gone. A draft in the editor saves before the
  // delete, so restoring brings back what was typed.
  const deleting = useRef(false);
  const restore = useCallback(
    async (u: Undo & { kind: "delete" }) => {
      dropUndo(u);
      try {
        await host.invoke("note.restore", { id: u.noteId });
        go("inbox");
        selectArriving(u.noteId);
        focusOn("list");
        showToast(`Restored '${u.title}'.`);
      } catch {
        showToast(`Couldn't restore '${u.title}'.`);
      }
    },
    [dropUndo, host, go, selectArriving, focusOn, showToast],
  );
  const trash = async (id: string) => {
    if (deleting.current) return;
    deleting.current = true;
    const wasSelected = selectedIdRef.current === id;
    let title = noteName(id);
    try {
      if (wasSelected) {
        // The draft saves first, so the name below is the one the note has now.
        await flushRef.current();
        title = noteName(id);
        const list = visibleNotesRef.current;
        const at = list.findIndex((n) => n.id === id);
        const next = at >= 0 ? (list[at + 1] ?? list[at - 1]) : undefined;
        selectNote(next?.id ?? null);
      }
      await host.invoke("note.delete", { id });
      const u: Undo = { kind: "delete", noteId: id, title };
      pushUndo(u);
      showToast(
        `Deleted '${title}'.`,
        {
          action: {
            label: `Undo ${keyLabel("Mod+Z", platform)}`,
            run: () => {
              void restore(u);
            },
          },
        },
        id,
      );
    } catch {
      if (wasSelected) selectNote(id);
      showToast(`Couldn't delete '${title}'. It's still here.`);
    } finally {
      deleting.current = false;
    }
  };
  const trashRef = useRef(trash);
  trashRef.current = trash;

  // Actions: checking one off is a small win. Mur is happy and the toast
  // says so, with Undo; reopening one (Undo, or from Completed) says so too.
  const reopenAction = useCallback(
    async (u: Undo & { kind: "done" }) => {
      dropUndo(u);
      try {
        await host.invoke("actions.toggle", {
          noteId: u.noteId,
          actionId: u.actionId,
          done: false,
        });
        showToast(`Reopened '${clip(u.text)}'.`);
      } catch {
        showToast(`Couldn't reopen '${clip(u.text)}'.`);
      }
    },
    [dropUndo, host, showToast],
  );
  const onActionToggled = useCallback(
    (item: { noteId: string; id: string; text: string }, done: boolean) => {
      if (!done) {
        setUndos((s) =>
          s.filter(
            (u) =>
              !(
                u.kind === "done" &&
                u.noteId === item.noteId &&
                u.actionId === item.id
              ),
          ),
        );
        showToast(`Reopened '${clip(item.text)}'.`);
        return;
      }
      const u: Undo = {
        kind: "done",
        noteId: item.noteId,
        actionId: item.id,
        text: item.text,
      };
      pushUndo(u);
      murFlash("happy", 2200);
      showToast(`Done: '${clip(item.text)}'.`, {
        action: {
          label: `Undo ${keyLabel("Mod+Z", platform)}`,
          run: () => {
            void reopenAction(u);
          },
        },
      });
    },
    [pushUndo, murFlash, showToast, platform, reopenAction],
  );
  const onDeleteNote = useCallback((id: string) => {
    void trashRef.current(id);
  }, []);
  const onNoteRestored = useCallback(
    (id: string) => {
      setUndos((s) =>
        s.filter((u) => !(u.kind === "delete" && u.noteId === id)),
      );
      if (toastDeleteNoteIdRef.current === id) dismissToast();
      void refreshNote(id, "updated");
    },
    [dismissToast, refreshNote],
  );
  const onNotePurged = useCallback(
    (id: string | null) => {
      setUndos((s) =>
        s.filter(
          (u) => !(u.kind === "delete" && (id === null || u.noteId === id)),
        ),
      );
      if (
        toastDeleteNoteIdRef.current !== null &&
        (id === null || toastDeleteNoteIdRef.current === id)
      ) {
        dismissToast();
      }
    },
    [dismissToast],
  );

  const capture = useCallback(() => {
    host.invoke("capture.summon", {}).catch(() => {
      showToast("Couldn't open the capture window.");
    });
  }, [host, showToast]);

  // The chord leader (`G`) waiting for its second key, and when it was pressed.
  const chordRef = useRef<{ leader: string; at: number } | null>(null);

  // ---- the command palette (S5) -------------------------------------------

  const [palette, setPalette] = useState<{ query: string } | null>(null);
  const [palettePos, setPalettePos] = useState({ at: 0, total: 0 });
  const paletteOpener = useRef<HTMLElement | null>(null);
  const paletteWasOpen = useRef(false);
  /** What a chosen row does, once the palette has closed and given focus back. */
  const pendingRun = useRef<(() => void) | null>(null);
  const openPalette = (query = "") => {
    paletteOpener.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setPalettePos({ at: 0, total: 0 });
    setPalette({ query });
  };
  const closePalette = useCallback(() => {
    setPalette(null);
  }, []);
  const runPalette = useCallback((fn: () => void) => {
    pendingRun.current = fn;
    setPalette(null);
  }, []);
  useEffect(() => {
    if (palette) {
      paletteWasOpen.current = true;
      return;
    }
    if (!paletteWasOpen.current) return;
    paletteWasOpen.current = false;
    // Focus goes back to what opened it; a row that moves focus does so after.
    const back = paletteOpener.current;
    if (back?.isConnected) back.focus();
    else focusOn("list");
    const run = pendingRun.current;
    pendingRun.current = null;
    run?.();
  }, [palette, focusOn]);

  /** Open a note from the palette: a note hit, or an action's source note. */
  const openNote = useCallback(
    (id: string) => {
      navigateToNote(id);
      focusOn("list");
    },
    [navigateToNote, focusOn],
  );

  // Open Spark (the `app.toggle` hotkey) lands on the Inbox, keyboard on the list.
  useEffect(
    () =>
      host.onMainToggled((p) => {
        if (!p.visible) return;
        go("inbox");
        focusOn("list");
      }),
    [host, go, focusOn],
  );

  /** A new, empty note in the main window (`Mod+N`): selected, with the caret in its title. */
  const newNote = async () => {
    go("inbox");
    try {
      const created = await host.invoke("note.create", { body: "" });
      if (searchTextRef.current !== "") onSearch("");
      cacheNote(created);
      selectArriving(created.id);
      focusOn("editor");
    } catch {
      showToast("Couldn't start a new note.");
    }
  };

  /** Bumped by `C`: the reader's color menu opens. */
  const [colorOpen, setColorOpen] = useState(0);

  /** The Companion always opens on Mur; clicking its rail slot again changes nothing. */
  const navDest = nav.dest;
  const openCompanion = useCallback(() => {
    if (navDest !== "companion") setCompanionTab("mur");
    go("companion");
  }, [navDest, go]);

  /** A note is open in the inbox: what Delete acts on. */
  const noteOpen = nav.dest === "inbox" && selectedId !== null;

  /**
   * Runs a command by id; false when it does not apply right now (so the key
   * stays free for the browser). The keys and the palette both come through
   * here.
   */
  const exec = (id: CommandId, target: EventTarget | null = null): boolean => {
    switch (id) {
      case "palette":
        openPalette();
        return true;
      case "note.actions":
        openPalette("Action: ");
        return true;
      case "capture":
        capture();
        return true;
      case "note.new":
        void newNote();
        return true;
      case "search":
      case "list":
      case "editor":
        go("inbox");
        focusOn(id === "search" ? "search" : id);
        return true;
      case "line.action": {
        const open = lineActionRef.current;
        if (!noteOpen || !open) return false;
        open();
        return true;
      }
      case "line.remove_action":
      case "note.clear_actions":
      case "note.find_actions": {
        const run = (
          id === "line.remove_action"
            ? removeActionRef
            : id === "note.clear_actions"
              ? clearActionsRef
              : findActionsRef
        ).current;
        if (!noteOpen || !run) return false;
        run();
        return true;
      }
      case "go.actions":
        go("actions");
        return true;
      case "go.companion":
        openCompanion();
        return true;
      case "settings":
        go("settings");
        focusOn("settings");
        return true;
      case "window.close":
        if (!host.closeWindow) return false;
        host.closeWindow();
        return true;
      case "delete":
        if (!noteOpen || !selectedId) return false;
        void trash(selectedId);
        return true;
      case "undo": {
        // The newest thing that can be taken back, and only that.
        const u = undos[undos.length - 1];
        if (!u) return false;
        if (u.kind === "delete") {
          if (isTextField(target)) return false;
          void restore(u);
          return true;
        }
        if (u.kind === "done") {
          if (isTextField(target)) return false;
          void reopenAction(u);
          return true;
        }
        if (isTextField(target) || u.noteId !== selectedId) return false;
        dropUndo(u);
        u.run();
        return true;
      }
      case "text.reset":
        return false; // the Appearance pane's own key
      case "color": {
        // From the list or the reader, with a note open (never while typing).
        const region = regionOf(target);
        if (!noteOpen || (region !== "list" && region !== "editor")) {
          return false;
        }
        setColorOpen((n) => n + 1);
        return true;
      }
    }
  };
  const execRef = useRef(exec);
  execRef.current = exec;

  /** Runs an action; true when the key was used. */
  const run = (a: ShellAction, target: EventTarget | null): boolean => {
    switch (a.type) {
      case "cmd":
        return exec(a.id, target);
      case "chord":
        chordRef.current = { leader: a.leader, at: Date.now() };
        return true;
      case "open":
        focusOn("editor");
        return true;
      case "move": {
        if (visibleNotes.length === 0) return true;
        const i = visibleNotes.findIndex((n) => n.id === selectedId);
        const to =
          a.to === "down"
            ? Math.min(visibleNotes.length - 1, i + 1)
            : a.to === "up"
              ? Math.max(0, i < 0 ? 0 : i - 1)
              : a.to === "first"
                ? 0
                : visibleNotes.length - 1;
        selectNote(visibleNotes[to]?.id ?? null);
        return true;
      }
      case "fold": {
        const at =
          selectedId === null ? -1 : (noteIndexById.get(selectedId) ?? -1);
        const sel = notes[at];
        if (ranked || !sel) return false;
        toggleDay(dayOf(sel.createdAt));
        return true;
      }
      case "unfold": {
        // On the first note under a folded day: open that day.
        const at =
          selectedId === null ? -1 : (noteIndexById.get(selectedId) ?? -1);
        const above = ranked || at < 1 ? undefined : notes[at - 1];
        const day = above && dayOf(above.createdAt);
        if (day === undefined || !folded.has(day)) return false;
        toggleDay(day);
        return true;
      }
      case "back": {
        if (toast?.action !== undefined) {
          setToast(null);
          return true;
        }
        if (nav.dest === "settings") {
          // A text field gives up focus first; the next Esc leaves.
          if (isTextField(target) && target instanceof HTMLElement) {
            target.blur();
          } else {
            go(nav.back);
          }
          return true;
        }
        const region = regionOf(target);
        if (region === "search") {
          onSearch("");
          focusOn("list");
          return true;
        }
        // From the editor, Esc first leaves for the list.
        if (region === "editor") {
          focusOn("list");
          return true;
        }
        return false;
      }
    }
  };

  // Single stable keydown listener mounted once, delegating through a ref
  // refreshed synchronously on every commit so keys always see the on-screen
  // frame without re-registering on window every render.
  const handleKeyDown = (e: KeyboardEvent) => {
    // The palette answers its own keys; nothing behind it hears them.
    if (e.defaultPrevented || e.isComposing || firstRun || palette) return;
    // Bare `/` on Actions belongs to ActionsView's own window listener, which
    // brings out its filter, whenever it has actions to filter (its tabs are
    // up). Our stable listener attaches before child views.
    if (
      nav.dest === "actions" &&
      e.key === "/" &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      document.querySelector('[role="tablist"][aria-label="Actions"]') !== null
    ) {
      return;
    }
    const armedChord = chordRef.current;
    const action = resolveShellKey(e, {
      dest: nav.dest,
      region: regionOf(e.target),
      chord:
        armedChord && Date.now() - armedChord.at < CHORD_MS
          ? armedChord.leader
          : null,
    });
    // A chord is the leader and the very next key: anything else ends it.
    if (action?.type !== "chord" && !MODIFIER_KEYS.has(e.key)) {
      chordRef.current = null;
    }
    if (action && run(action, e.target)) e.preventDefault();
  };
  const keydownHandlerRef = useRef(handleKeyDown);
  useLayoutEffect(() => {
    keydownHandlerRef.current = handleKeyDown;
  });
  useLayoutEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      keydownHandlerRef.current(e);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const selectedIndex =
    selectedId !== null ? (noteIndexById.get(selectedId) ?? -1) : -1;
  const shownTotal = activeColor ? notes.length : resultTotal;
  const empty =
    !notesLoading &&
    !notesError &&
    notesTotal === 0 &&
    notes.length === 0 &&
    notesQuery === "";

  const hotkey = hotkeyLabel(
    (effectiveSettings?.hotkeys ?? hotkeyStatus?.bindings)?.find(
      (b) => b.action === "capture.quick",
    )?.keys ?? "F2",
    platform,
  );
  const activePalettePos = palette ? palettePos : null;
  const { counter, hints, status } = useMemo(
    () =>
      footerFor({
        dest: nav.dest,
        tab: companionTab,
        level: companionLevel,
        pane,
        step: appearance.textStep.step,
        position: selectedIndex + 1,
        total: shownTotal,
        empty,
        hotkey,
        platform,
        palette: activePalettePos,
      }),
    [
      nav.dest,
      companionTab,
      companionLevel,
      pane,
      appearance.textStep.step,
      selectedIndex,
      shownTotal,
      empty,
      hotkey,
      platform,
      activePalettePos,
    ],
  );

  // The palette's rows: computed lazily only while the palette is open, and
  // kept referentially stable across `palettePos` updates so Palette's fuzzy
  // rank() memo is never invalidated on arrow/hover.
  const paletteOpen = palette !== null;
  const hasCloseWindow = host.closeWindow !== undefined;
  const paletteCommands = useMemo<readonly PaletteEntry[]>(() => {
    if (!paletteOpen) return EMPTY_PALETTE_COMMANDS;
    const applicable = COMMANDS.filter(
      (c) =>
        c.palette !== undefined &&
        (c.palette === true || noteOpen) &&
        (c.id !== "window.close" || hasCloseWindow) &&
        // On an action's line the palette offers Remove action instead.
        (c.id !== "line.action" ||
          (lineActionRef.current !== null &&
            removeActionRef.current === null)) &&
        (c.id !== "line.remove_action" || removeActionRef.current !== null) &&
        (c.id !== "note.clear_actions" || clearActionsRef.current !== null) &&
        (c.id !== "note.find_actions" || findActionsRef.current !== null),
    );
    return [
      ...applicable.filter((c) => c.palette === "note"),
      ...applicable.filter((c) => c.palette === true),
    ].map((c) => {
      const aria = ariaShortcut(c, platform);
      return {
        id: c.id,
        label: c.title,
        keys: keycaps(c, platform, hotkey),
        ...(aria && { aria }),
        icon: c.icon,
        run: () => {
          execRef.current(c.id);
        },
      };
    });
  }, [paletteOpen, noteOpen, hasCloseWindow, platform, hotkey]);

  const paletteSettings = useMemo(() => {
    if (!paletteOpen) return EMPTY_PALETTE_SETTINGS;
    return SETTINGS_PANES.map((p) => ({
      id: p.id,
      label: p.label,
      run: () => {
        setPane(p.id);
        go("settings");
        focusOn("settings");
      },
    }));
  }, [paletteOpen, go, focusOn]);

  const commandsKey = useMemo(() => keyLabel("Mod+K", platform), [platform]);

  // ---- Note colors (Wave 2) ------------------------------------------------

  const setColor = useCallback(
    (id: string, color: NoteColor | null) => {
      // The list and the reader follow through `note.changed`.
      host.invoke("note.set_color", { id, color }).catch(() => {
        showToast("Couldn't set the color.");
      });
    },
    [host, showToast],
  );
  const renameColors = useCallback(() => {
    setPane("colors");
    go("settings");
    focusOn("settings");
  }, [go, focusOn]);
  const colorNames = settings?.colorNames;
  const selectedColor = useMemo(() => {
    const n = selectedId
      ? (loadedNotes.find((x) => x.id === selectedId) ?? getCached(selectedId))
      : undefined;
    return n && noteColor(n);
  }, [loadedNotes, selectedId, getCached]);
  const readerColor = useMemo<ReaderColor | undefined>(
    () =>
      selectedId
        ? {
            color: selectedColor,
            names: colorNames,
            open: colorOpen,
            onSet: (color) => {
              setColor(selectedId, color);
            },
            onRename: renameColors,
          }
        : undefined,
    [selectedId, selectedColor, colorNames, colorOpen, setColor, renameColors],
  );

  const onOpenRow = useCallback(
    (id: string) => {
      selectNote(id);
      focusOn("editor");
    },
    [selectNote, focusOn],
  );

  const handleFirstRunDone = useCallback(
    (to?: SettingsPane) => {
      setFirstRun(null);
      refreshNotes();
      if (to) {
        setPane(to);
        go("settings");
        focusOn("settings");
      } else {
        go("inbox");
        focusOn("list");
      }
    },
    [refreshNotes, go, focusOn],
  );

  const newCapture = <NewCaptureButton hotkey={hotkey} onClick={capture} />;
  const savedAutomatically =
    pane === "general" || pane === "appearance" || pane === "colors" ? (
      <span className="shell-saved-auto">Saved automatically</span>
    ) : null;

  // The inbox stays mounted behind the other destinations (hidden, not torn
  // down), so the list keeps its scroll, the reader its draft and focus, and
  // Mod+1 and Mod+2 from Settings land at once.
  let inbox: React.JSX.Element;
  if (notesError && notes.length === 0) {
    inbox = (
      <div className="shell-panes-error">
        <Banner
          label="Couldn't read your notes."
          cause="They are still on this computer."
          detail={notesError}
          action={{ label: "Retry", run: refreshNotes }}
        />
      </div>
    );
  } else if (empty) {
    inbox = <EmptyState hotkey={hotkey} commandsKey={commandsKey} />;
  } else {
    inbox = (
      <div className="shell-panes">
        <div className="shell-list-pane">
          {relation ? (
            <RelationView
              host={host}
              target={relation}
              onOpen={openFromRelation}
              onClose={closeRelation}
              listRef={listRef}
            />
          ) : (
            <>
              {notesError && (
                <Banner
                  label="Couldn't read your notes."
                  cause="What you see may be out of date."
                  detail={notesError}
                  action={{ label: "Retry", run: refreshNotes }}
                />
              )}
              <ColorChips
                inUse={colorsInUse}
                active={activeColor}
                names={colorNames}
                onPick={setColorFilter}
              />
              {notesLoading && notes.length === 0 ? (
                <ListSkeleton />
              ) : notes.length === 0 ? (
                <p className="shell-nomatch" role="status">
                  No notes match “{notesQuery}”.{" "}
                  <span>Esc clears the search.</span>
                </p>
              ) : (
                <InboxList
                  notes={notes}
                  selectedId={selectedId}
                  density={appearance.density}
                  step={appearance.textStep.step}
                  hasMore={hasMore}
                  loadingMore={loadingMore}
                  ranked={ranked}
                  visible={nav.dest === "inbox"}
                  folded={folded}
                  onFold={toggleDay}
                  onSelect={selectNote}
                  onOpen={onOpenRow}
                  onDelete={onDeleteNote}
                  onColor={setColor}
                  colorNames={colorNames}
                  loadMore={loadMore}
                  listRef={listRef}
                />
              )}
            </>
          )}
        </div>
        <Reader
          host={host}
          noteId={selectedId}
          getCached={getCached}
          cacheNote={cacheNote}
          titleRef={titleRef}
          bodyRef={bodyRef}
          platformOs={platform.os}
          flushRef={flushRef}
          lineActionRef={lineActionRef}
          removeActionRef={removeActionRef}
          clearActionsRef={clearActionsRef}
          findActionsRef={findActionsRef}
          onToast={onReaderToast}
          onActionAdded={onActionAdded}
          onDelete={onDeleteNote}
          onOpenRelation={setRelation}
          jumpTo={jump}
          onJumped={onJumped}
          {...(readerColor && { color: readerColor })}
        />
      </div>
    );
  }

  let other: React.JSX.Element | null = null;
  if (nav.dest === "settings") {
    other = (
      <SettingsFrame
        host={host}
        settings={effectiveSettings}
        pane={pane}
        onPane={setPane}
        appearance={appearance}
        update={updateSettings}
        flushEditor={flushEditor}
        onReplayOnboarding={replayOnboarding}
        onOpenCompanion={openCompanion}
        onNoteRestored={onNoteRestored}
        onNotePurged={onNotePurged}
        hotkeyStatus={hotkeyStatus}
        hotkeyHeard={hotkeyHeard}
        onBindingsChanged={onBindingsChanged}
        updateState={updateState}
      />
    );
  } else if (nav.dest === "actions") {
    other = (
      <div className="shell-view">
        <ActionsView
          host={host}
          onJumpToNote={openAction}
          onToast={onReaderToast}
          onToggled={onActionToggled}
          colorNames={colorNames}
          view={actionsView}
          onView={setActionsView}
          sounds={settings?.sounds === false ? null : actionSounds}
        />
      </div>
    );
  } else if (nav.dest === "companion") {
    other = (
      <CompanionView
        host={host}
        settings={effectiveSettings}
        update={updateSettings}
        tab={companionTab}
        onTab={setCompanionTab}
        onStartEdition={() => {
          setEditionOpen(true);
        }}
        counts={companionCounts}
        share={settings ? share : undefined}
      />
    );
  }

  if (firstRun) {
    return (
      <FirstRun
        host={host}
        replay={firstRun.replay}
        update={update}
        onDone={handleFirstRunDone}
      >
        <Toast key={toast?.id} toast={toast} onDismiss={dismissToast} />
      </FirstRun>
    );
  }

  return (
    <LookProvider value={lookValue}>
      <div className="shell">
        <Rail
          active={nav.dest}
          onGo={(dest) => {
            // Inbox from the rail is always the whole list, even from a
            // #tag / @mention view.
            if (dest === "inbox") setRelation(null);
            if (dest === "companion") openCompanion();
            else go(dest);
          }}
          mur={mur}
          {...(updateWaiting && { dots: UPDATE_DOT })}
        />
        <div className="shell-main">
          {nav.dest === "inbox" ? (
            <Header
              title={TITLES.inbox}
              {...(notesLoading && notesTotal === 0
                ? {}
                : { count: shownTotal })}
              search={
                <SearchField
                  value={searchText}
                  onChange={onSearch}
                  inputRef={searchRef}
                />
              }
              right={newCapture}
            />
          ) : nav.dest === "companion" ? null : (
            <Header
              title={TITLES[nav.dest]}
              right={nav.dest === "settings" ? savedAutomatically : newCapture}
            />
          )}
          <div className="shell-inbox" hidden={nav.dest !== "inbox"}>
            {inbox}
          </div>
          {other}
        </div>
        <Footer counter={counter} hints={hints} {...(status && { status })} />
        <Toast key={toast?.id} toast={toast} onDismiss={dismissToast} />
        {unlock && (
          <UnlockCard
            key={unlock.id}
            reward={unlock.reward}
            ready={unlock.ready}
            {...(murLook && { look: murLook })}
            onWear={() => {
              leaveCard();
              // Before the first read there is no look to build on: writing
              // now would wipe the saved one.
              if (settings) {
                updateSettings({
                  murLook: wear(
                    murLook ?? {},
                    unlock.reward.slot,
                    unlock.reward.id,
                  ),
                });
              }
            }}
            onLater={() => {
              leaveCard();
              if (unlock.ready) setEditionOpen(true);
            }}
          />
        )}
        {editionOpen && editionReady && (
          <EditionDialog
            prestige={prestige}
            pts={editionPts}
            look={murLook ?? {}}
            onStart={startEdition}
            fallbackFocus={companionHome}
            onClose={() => {
              setEditionOpen(false);
            }}
          />
        )}
        {palette && (
          <Palette
            host={host}
            commands={paletteCommands}
            settings={paletteSettings}
            openNote={openNote}
            initialQuery={palette.query}
            onClose={closePalette}
            onRun={runPalette}
            onPosition={setPalettePos}
          />
        )}
      </div>
    </LookProvider>
  );
}

/** The footer follows the surface: only keys that work here, and the position in the current set. */
function footerFor({
  dest,
  tab,
  level,
  pane,
  step,
  position,
  total,
  empty,
  hotkey,
  platform,
  palette,
}: {
  dest: Dest;
  tab: CompanionTab;
  /** The Companion's level, once the stats have landed. */
  level: number | null;
  pane: SettingsPane;
  step: number;
  position: number;
  total: number;
  empty: boolean;
  hotkey: string;
  platform: PlatformInfo;
  /** The palette is open: its position, and the footer follows it. */
  palette: { at: number; total: number } | null;
}): { counter: string; hints: Hint[]; status?: string } {
  if (palette) {
    return {
      counter: `${String(palette.at)} of ${String(palette.total)}`,
      hints: [...PALETTE_HINTS],
      status: "Type to filter commands",
    };
  }
  if (dest === "settings") {
    const at = SETTINGS_PANES.findIndex((p) => p.id === pane) + 1;
    return pane === "appearance"
      ? {
          counter: `${String(step)} / 5`,
          hints: [
            { keys: ["←→"], label: "Adjust" },
            hintFor("text.reset", platform),
            { keys: ["Esc"], label: "Back" },
          ],
        }
      : {
          counter: `${String(at)} / ${String(SETTINGS_PANES.length)}`,
          hints: [
            { keys: ["↑↓"], label: "Move" },
            { keys: ["↵"], label: "Open" },
            { keys: ["Esc"], label: "Back" },
          ],
        };
  }
  const k = (spec: string) => keyLabel(spec, platform);
  if (dest === "actions") {
    return {
      counter: "",
      hints: [
        { keys: ["↑↓"], label: "Move" },
        { keys: ["Space"], label: "Done" },
        { keys: ["D"], label: "Snooze" },
        { keys: [k("Alt+↑↓")], label: "Reorder" },
        { keys: ["↵"], label: "Open note" },
        { keys: ["/"], label: "Filter" },
      ],
    };
  }
  if (dest === "companion") {
    return {
      counter: level === null ? "" : `Level ${String(level)} / 10`,
      hints:
        tab === "mur"
          ? [
              { keys: ["2"], label: "Collection" },
              { keys: ["←→"], label: "Slot" },
              { keys: ["↵"], label: "Wear" },
              { keys: ["C"], label: "Share" },
              hintFor("go.companion", platform),
            ]
          : [
              { keys: ["1"], label: "Mur" },
              { keys: ["↑↓"], label: "Editions" },
              { keys: ["C"], label: "Share" },
              hintFor("go.companion", platform),
            ],
    };
  }
  if (empty) {
    return {
      counter: "0 notes",
      hints: [
        hintFor("capture", platform, hotkey),
        hintFor("palette", platform),
      ],
    };
  }
  return {
    counter: `${String(position)} / ${String(total)}`,
    hints: inboxHints(platform),
  };
}
