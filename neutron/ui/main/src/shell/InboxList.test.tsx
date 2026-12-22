// @vitest-environment jsdom
/**
 * S2, the notes list: still virtualized at 10,000 rows, rows sized by density
 * and text step, the selection marker, tags on the selected row only, `now`
 * in the date slot, and the listbox a11y.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useRef } from "react";
import type { ColorNames, Note, NoteColor } from "@neutron/contracts";
import { InboxList } from "./InboxList.js";
import { dayOf } from "./format.js";
import { dayHeight, rowHeight, type Density } from "./rows.js";
import { note } from "./testHost.js";

beforeEach(() => {
  // jsdom has no layout: report a viewport for the scroll container only.
  // Rows report 0, so the virtualizer uses the row-height estimates.
  for (const [prop, value] of [
    ["offsetHeight", 600],
    ["offsetWidth", 400],
  ] as const) {
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("shell-list-scroll") ? value : 0;
      },
    });
  }
});
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
});

const many = (n: number, extra: Partial<Note> = {}): Note[] =>
  Array.from({ length: n }, (_, i) =>
    note(i + 1, `Note ${String(i)}`, `body ${String(i)}`, extra),
  );

const NONE: ReadonlySet<number> = new Set();

function List(props: {
  notes: Note[];
  selectedId?: string | null;
  density?: Density;
  step?: number;
  hasMore?: boolean;
  visible?: boolean;
  ranked?: boolean;
  folded?: ReadonlySet<number>;
  onFold?: (day: number) => void;
  loadMore?: () => void;
  onSelect?: (id: string) => void;
  onOpen?: (id: string) => void;
  onColor?: (id: string, color: NoteColor | null) => void;
  colorNames?: ColorNames;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  return (
    <InboxList
      notes={props.notes}
      selectedId={props.selectedId ?? null}
      density={props.density ?? "comfortable"}
      step={props.step ?? 3}
      hasMore={props.hasMore ?? false}
      loadingMore={false}
      {...(props.visible !== undefined && { visible: props.visible })}
      {...(props.ranked && { ranked: true })}
      folded={props.folded ?? NONE}
      onFold={props.onFold ?? (() => {})}
      onSelect={props.onSelect ?? (() => {})}
      onOpen={props.onOpen ?? (() => {})}
      {...(props.onColor && { onColor: props.onColor })}
      {...(props.colorNames && { colorNames: props.colorNames })}
      loadMore={props.loadMore ?? (() => {})}
      listRef={listRef}
    />
  );
}

const rows = () => screen.getAllByRole("option");
const top = (el: HTMLElement) =>
  Number(/translateY\((-?[\d.]+)px\)/.exec(el.style.transform)?.[1]);
/** Every list opens with a day header: rows start below it. */
const HEAD = dayHeight(3);
const days = () => [...document.querySelectorAll<HTMLElement>(".shell-day")];

describe("virtualized list", () => {
  it("renders a bounded window of 10,000 notes, each measurable", async () => {
    render(<List notes={many(10_000)} />);
    await waitFor(() => {
      expect(rows().length).toBeGreaterThan(0);
    });
    expect(rows().length).toBeLessThan(100);
    for (const r of rows()) expect(r.hasAttribute("data-index")).toBe(true);
  });

  it("asks for the next keyset page when the last row renders", async () => {
    const loadMore = vi.fn();
    render(<List notes={many(5)} hasMore loadMore={loadMore} />);
    await waitFor(() => {
      expect(loadMore).toHaveBeenCalled();
    });
  });
});

describe("row height follows density and text step", () => {
  it.each([
    ["comfortable", 3],
    ["comfortable", 1],
    ["comfortable", 5],
    ["compact", 3],
    ["compact", 1],
    ["compact", 5],
  ] as const)("%s at step %i", async (density, step) => {
    render(<List notes={many(4)} density={density} step={step} />);
    await waitFor(() => {
      expect(rows().length).toBe(4);
    });
    const h = rowHeight(density, step);
    const d = dayHeight(step);
    expect(rows().map(top)).toEqual([d, d + h, d + 2 * h, d + 3 * h]);
  });

  it("comfortable M is 68px and compact is 36px", async () => {
    const { unmount } = render(<List notes={many(2)} />);
    await waitFor(() => {
      expect(rows().length).toBe(2);
    });
    expect(top(rows()[1] as HTMLElement)).toBe(HEAD + 68);
    unmount();
    render(<List notes={many(2)} density="compact" />);
    await waitFor(() => {
      expect(rows().length).toBe(2);
    });
    expect(top(rows()[1] as HTMLElement)).toBe(HEAD + 36);
  });

  it("re-sizes when the density changes, without remounting the list", async () => {
    const notes = many(3);
    const { rerender } = render(<List notes={notes} />);
    await waitFor(() => {
      expect(rows().length).toBe(3);
    });
    expect(top(rows()[1] as HTMLElement)).toBe(HEAD + 68);
    rerender(<List notes={notes} density="compact" />);
    await waitFor(() => {
      expect(top(rows()[1] as HTMLElement)).toBe(HEAD + 36);
    });
  });
});

describe("selection", () => {
  it("is a listbox with the selected row as the active option", async () => {
    const notes = many(3);
    const id = notes[1]?.id ?? "";
    render(<List notes={notes} selectedId={id} />);
    const box = await screen.findByRole("listbox", { name: "Notes" });
    expect(box.getAttribute("aria-activedescendant")).toBe(`shell-note-${id}`);
    expect(box.tabIndex).toBe(0);
    expect(rows().map((r) => r.getAttribute("aria-selected"))).toEqual([
      "false",
      "true",
      "false",
    ]);
  });

  it("one marker sits on the selected row and moves with the selection", async () => {
    const notes = many(5);
    const { rerender } = render(
      <List notes={notes} selectedId={notes[1]?.id ?? null} />,
    );
    const marker = await screen.findByTestId("row-marker");
    expect(marker.style.transform).toBe(`translateY(${String(HEAD + 68)}px)`);
    expect(marker.style.height).toBe("68px");

    rerender(<List notes={notes} selectedId={notes[3]?.id ?? null} />);
    // The same element, so its transform transition can run.
    expect(screen.getByTestId("row-marker")).toBe(marker);
    await waitFor(() => {
      expect(marker.style.transform).toBe(
        `translateY(${String(HEAD + 204)}px)`,
      );
    });
  });

  it("the marker's spring is off under reduced motion", async () => {
    document.documentElement.dataset.motion = "reduced";
    render(<List notes={many(2)} selectedId={null} />);
    const box = await screen.findByRole("listbox");
    expect(box.style.getPropertyValue("--snap-ms")).toBe("0ms");
  });

  it("a click selects and a double-click opens", async () => {
    const onSelect = vi.fn();
    const onOpen = vi.fn();
    const notes = many(3);
    render(<List notes={notes} onSelect={onSelect} onOpen={onOpen} />);
    const second = (await screen.findAllByRole("option"))[1] as HTMLElement;
    fireEvent.click(second);
    expect(onSelect).toHaveBeenCalledWith(notes[1]?.id);
    fireEvent.doubleClick(second);
    expect(onOpen).toHaveBeenCalledWith(notes[1]?.id);
  });
});

describe("row content", () => {
  it("shows tags on the selected row only", async () => {
    const notes = many(3, { tags: ["pricing", "strategy"] });
    render(<List notes={notes} selectedId={notes[0]?.id ?? null} />);
    await waitFor(() => {
      expect(rows().length).toBe(3);
    });
    const [first, second] = rows() as [HTMLElement, HTMLElement];
    expect(within(first).getByText("#pricing")).toBeTruthy();
    expect(within(first).getByText("#strategy")).toBeTruthy();
    expect(within(second).queryByText("#pricing")).toBeNull();
  });

  it("the selected row with tags is taller, by the tag line", async () => {
    const notes = many(3, { tags: ["a"] });
    render(<List notes={notes} selectedId={notes[0]?.id ?? null} />);
    await waitFor(() => {
      expect(rows().length).toBe(3);
    });
    expect(top(rows()[1] as HTMLElement)).toBe(
      HEAD + rowHeight("comfortable", 3, true),
    );
    expect(top(rows()[1] as HTMLElement)).toBe(HEAD + 88);
  });

  it("a just-captured note says now; older ones say how old, even when edited now", async () => {
    const now = new Date().toISOString();
    const fresh = note(2, "Fresh", "just now", {
      createdAt: now,
      updatedAt: now,
    });
    const old = note(1, "Old", "long ago", {
      createdAt: "2020-01-02T12:00:00.000Z",
      updatedAt: now,
    });
    render(<List notes={[fresh, old]} />);
    await waitFor(() => {
      expect(rows().length).toBe(2);
    });
    expect(within(rows()[0] as HTMLElement).getByText("now")).toBeTruthy();
    expect(
      within(rows()[1] as HTMLElement).getByText("Jan 2 2020"),
    ).toBeTruthy();
  });

  it("a title-less capture shows its first line as the title", async () => {
    render(<List notes={[note(1, "", "just a body")]} />);
    expect(await screen.findByText("just a body")).toBeTruthy();
    expect(screen.queryByText("Untitled")).toBeNull();
  });
});

describe("day groups (F1)", () => {
  // Tue Dec 8 2026, 15:00 local. Only Date is faked: the virtualizer's timers stay real.
  const NOW = new Date(2026, 11, 8, 15, 0);
  /** A note created (and last saved) at this local time. */
  const on = (n: number, y: number, m: number, d: number, h = 9) => {
    const at = new Date(y, m, d, h).toISOString();
    return note(n, `Note ${String(n)}`, "body", {
      createdAt: at,
      updatedAt: at,
    });
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const dated = [
    on(6, 2026, 11, 8, 14),
    on(5, 2026, 11, 8, 0),
    on(4, 2026, 11, 7, 23),
    on(3, 2026, 11, 5),
    on(2, 2025, 11, 5),
  ];
  const header = (d: HTMLElement) => [
    d.querySelector(".shell-day-label")?.textContent,
    d.querySelector(".shell-day-count")?.textContent,
  ];

  it("groups rows by the local day of their date: Today, Yesterday, then the weekday and date, each with a count", async () => {
    render(<List notes={dated} />);
    await waitFor(() => {
      expect(rows().length).toBe(5);
    });
    expect(days().map(header)).toEqual([
      ["Today", "2"],
      ["Yesterday", "1"],
      ["Sat, Dec 5", "1"],
      ["Fri, Dec 5, 2025", "1"],
    ]);
    // Each header sits right above its rows; the top one is the stuck one.
    const [today, yesterday] = days() as [HTMLElement, HTMLElement];
    const h = rowHeight("comfortable", 3);
    expect(today.style.position).toBe("sticky");
    expect(yesterday.style.position).toBe("absolute");
    expect(rows().map(top).slice(0, 3)).toEqual([
      HEAD,
      HEAD + h,
      2 * HEAD + 2 * h,
    ]);
    expect(top(yesterday)).toBe(HEAD + 2 * h);
  });

  it("groups by the day each note was created: an older note edited today stays under its own day", async () => {
    const edited = { ...on(3, 2026, 11, 5), updatedAt: NOW.toISOString() };
    const notes = [
      on(6, 2026, 11, 8, 14),
      on(5, 2026, 11, 8, 10),
      on(4, 2026, 11, 5, 12),
      edited,
      on(2, 2026, 11, 5, 8),
    ];
    render(<List notes={notes} />);
    await waitFor(() => {
      expect(rows().length).toBe(5);
    });
    expect(days().map(header)).toEqual([
      ["Today", "2"],
      ["Sat, Dec 5", "3"],
    ]);
    const row = screen.getByRole("option", {
      name: (name) => name.includes("Note 3"),
    });
    expect(top(row)).toBeGreaterThan(top(days()[1] as HTMLElement));
    // Its date and name say when it was created, like its header.
    expect(row.querySelector(".shell-row-date")?.textContent).toBe("Dec 5");
    expect(
      screen.getByRole("option", {
        name: (name) => name.includes("Note 3") && name.includes("Dec 5"),
      }),
    ).toBe(row);
  });

  it("saving an edit to an older note adds or moves no header", async () => {
    const notes = [
      on(6, 2026, 11, 8, 14),
      on(4, 2026, 11, 5, 12),
      on(3, 2026, 11, 5),
      on(2, 2026, 11, 5, 8),
    ];
    const { rerender } = render(<List notes={notes} />);
    await waitFor(() => {
      expect(rows().length).toBe(4);
    });
    const before = days();
    const shown = before.map(header);
    const saved = notes.map((n) =>
      n === notes[2] ? { ...n, rev: 2, updatedAt: NOW.toISOString() } : n,
    );
    rerender(<List notes={saved} />);
    expect(days().map(header)).toEqual(shown);
    // The same headers, kept by key: none added, none re-keyed.
    expect(days()).toHaveLength(before.length);
    days().forEach((d, i) => {
      expect(d).toBe(before[i]);
    });
  });

  it("headers are not options: the listbox owns the notes only, so the a11y tree stays a valid listbox", async () => {
    render(<List notes={dated} selectedId={dated[2]?.id ?? null} />);
    const box = await screen.findByRole("listbox", { name: "Notes" });
    await waitFor(() => {
      expect(rows().length).toBe(5);
    });
    expect(days()).toHaveLength(4);
    for (const d of days()) {
      expect(d.getAttribute("aria-hidden")).toBe("true");
      expect(d.getAttribute("role")).toBeNull();
    }
    const id = `shell-note-${dated[2]?.id ?? ""}`;
    expect(box.getAttribute("aria-activedescendant")).toBe(id);
    expect(
      rows().find((r) => r.getAttribute("aria-selected") === "true")?.id,
    ).toBe(id);
  });

  it("compact rows sit under their day header too", async () => {
    render(<List notes={dated} density="compact" />);
    await waitFor(() => {
      expect(rows().length).toBe(5);
    });
    expect(days()).toHaveLength(4);
    expect(rows().map(top).slice(0, 2)).toEqual([HEAD, HEAD + 36]);
  });

  it("the header of the top row sticks, even after its own place scrolls out of the window", async () => {
    const long = [
      ...Array.from({ length: 40 }, (_, i) => on(200 - i, 2026, 11, 8, 14)),
      on(5, 2026, 11, 7),
    ];
    render(<List notes={long} />);
    const box = await screen.findByRole("listbox");
    await waitFor(() => {
      expect(days().length).toBeGreaterThan(0);
    });
    expect(days()[0]?.style.position).toBe("sticky");
    box.scrollTop = 30 * 68;
    fireEvent.scroll(box);
    await waitFor(() => {
      expect(screen.queryByText("Note 200")).toBeNull();
    });
    const today = days().find((d) => header(d)[0] === "Today");
    expect(today?.style.position).toBe("sticky");
    expect(today?.style.transform).toBe("");
  });

  describe("folded days", () => {
    const todayKey = dayOf(dated[0]?.createdAt ?? "");

    it("a folded day drops its rows but keeps its header and its full count", async () => {
      render(<List notes={dated} folded={new Set([todayKey])} />);
      await waitFor(() => {
        expect(rows().length).toBe(3);
      });
      expect(days().map(header)).toEqual([
        ["Today", "2"],
        ["Yesterday", "1"],
        ["Sat, Dec 5", "1"],
        ["Fri, Dec 5, 2025", "1"],
      ]);
      expect(days()[0]?.classList.contains("shell-day-folded")).toBe(true);
      expect(days()[1]?.classList.contains("shell-day-folded")).toBe(false);
      // Headers stay out of the a11y tree; the keyboard path is the arrows.
      expect(days()[0]?.getAttribute("aria-hidden")).toBe("true");
    });

    it("clicking a header asks to fold its day, without taking focus from the list", async () => {
      const onFold = vi.fn();
      render(<List notes={dated} onFold={onFold} />);
      await waitFor(() => {
        expect(days().length).toBe(4);
      });
      const yesterday = days()[1] as HTMLElement;
      // A prevented mousedown leaves focus where it is (fireEvent returns false).
      expect(fireEvent.mouseDown(yesterday)).toBe(false);
      fireEvent.click(yesterday);
      expect(onFold).toHaveBeenCalledExactlyOnceWith(
        dayOf(dated[2]?.createdAt ?? ""),
      );
    });

    it("search results ignore folding", async () => {
      render(<List notes={dated} folded={new Set([todayKey])} ranked />);
      await waitFor(() => {
        expect(rows().length).toBe(5);
      });
      expect(days()).toHaveLength(0);
    });
  });
});

describe("note colors (F3, F6)", () => {
  const teal = note(3, "Standup", "body", { meta: { color: "teal" } });
  const plain = note(2, "Grocery", "body");
  const odd = note(1, "Odd", "body", { meta: { color: "magenta" } });
  const dot = (row: HTMLElement) =>
    row.querySelector<HTMLElement>(".shell-row-dot");

  it("a colored row shows its dot left of the title, selected too, and says the color's name", async () => {
    render(<List notes={[teal, plain, odd]} selectedId={teal.id} />);
    await waitFor(() => {
      expect(rows().length).toBe(3);
    });
    const row = screen.getByRole("option", { name: /Standup ?, Teal/ });
    expect(row.getAttribute("aria-selected")).toBe("true");
    const d = dot(row);
    expect(d?.style.background).toBe("var(--note-teal)");
    expect(d?.getAttribute("aria-hidden")).toBe("true");
    // Left of the title: the first thing in the title line.
    expect(row.querySelector(".shell-row-title")?.firstElementChild).toBe(d);
    // No color, or a key that isn't one of the eight: no dot, no name.
    for (const name of ["Grocery", "Odd"]) {
      const r = screen.getByRole("option", { name: new RegExp(name) });
      expect(dot(r)).toBeNull();
    }
  });

  it("the name is the user's, or the color's own when theirs is empty", async () => {
    const pink = note(4, "Trip", "body", { meta: { color: "pink" } });
    render(
      <List notes={[pink, teal]} colorNames={{ teal: "1:1s", pink: "  " }} />,
    );
    await waitFor(() => {
      expect(rows().length).toBe(2);
    });
    expect(
      screen.getByRole("option", { name: /Standup ?, 1:1s/ }),
    ).toBeTruthy();
    expect(screen.getByRole("option", { name: /Trip ?, Pink/ })).toBeTruthy();
  });

  it("the row menu has a Color row of eight named swatches, and Remove color on a colored note", async () => {
    const onColor = vi.fn();
    render(
      <List
        notes={[teal, plain]}
        onColor={onColor}
        colorNames={{ orange: "Q1 launch" }}
      />,
    );
    await waitFor(() => {
      expect(rows().length).toBe(2);
    });
    const open = (title: string) => {
      fireEvent.contextMenu(
        screen.getByRole("option", { name: new RegExp(title) }),
        { clientX: 10, clientY: 10 },
      );
      return screen.getByRole("menu");
    };

    let menu = open("Grocery");
    const swatches = within(
      within(menu).getByRole("group", { name: "Color" }),
    ).getAllByRole("menuitemradio");
    expect(swatches.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Q1 launch",
      "Yellow",
      "Green",
      "Teal",
      "Blue",
      "Violet",
      "Pink",
      "Gray",
    ]);
    expect(swatches.map((b) => b.title)).toEqual(
      swatches.map((b) => b.getAttribute("aria-label")),
    );
    expect(
      swatches.every((b) => b.getAttribute("aria-checked") === "false"),
    ).toBe(true);
    expect(
      within(menu).queryByRole("menuitem", { name: "Remove color" }),
    ).toBeNull();
    // Open still has the focus; ↑ wraps into the swatches.
    expect(document.activeElement?.textContent).toBe("Open");
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Gray");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Blue" }));
    expect(onColor).toHaveBeenLastCalledWith(plain.id, "blue");
    expect(screen.queryByRole("menu")).toBeNull();

    menu = open("Standup");
    expect(
      within(menu)
        .getByRole("menuitemradio", { name: "Teal" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Remove color" }),
    );
    expect(onColor).toHaveBeenLastCalledWith(teal.id, null);
  });
});

describe("AUDIT-22: hidden re-measure and arriving selection scroll", () => {
  it("re-measures rows after returning from hidden when density or text step changed while hidden", async () => {
    let containerHeight = 600;
    let rowPx = 74;
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains("shell-list-scroll")) {
          return containerHeight;
        }
        if (this.classList.contains("shell-row")) {
          return rowPx;
        }
        return 0;
      },
    });

    const notes = many(4);
    const { rerender } = render(
      <List
        notes={notes}
        selectedId={notes[1]?.id ?? null}
        density="comfortable"
        step={3}
        visible={true}
      />,
    );
    await waitFor(() => {
      expect(rows().length).toBe(4);
    });
    // A row's measured height: the gap to the next row (the day header above
    // them has no layout in jsdom, so it rides on its estimate).
    const gap = () =>
      top(rows()[1] as HTMLElement) - top(rows()[0] as HTMLElement);
    expect(gap()).toBe(74);

    // Hide the inbox (e.g. navigated to Settings -> Appearance): display:none yields 0px layout.
    containerHeight = 0;
    rowPx = 0;
    rerender(
      <List
        notes={notes}
        selectedId={notes[1]?.id ?? null}
        density="comfortable"
        step={3}
        visible={false}
      />,
    );

    // Change density and text step while hidden: must NOT measure against 0px layout.
    rerender(
      <List
        notes={notes}
        selectedId={notes[1]?.id ?? null}
        density="compact"
        step={5}
        visible={false}
      />,
    );
    expect(gap()).toBe(74);

    // Return to Inbox: layout geometry is live again with compact row height 42px.
    containerHeight = 600;
    rowPx = 42;
    rerender(
      <List
        notes={notes}
        selectedId={notes[1]?.id ?? null}
        density="compact"
        step={5}
        visible={true}
      />,
    );

    await waitFor(() => {
      expect(gap()).toBe(42);
    });
    expect(screen.getByTestId("row-marker").style.transform).toBe(
      `translateY(${String(top(rows()[1] as HTMLElement))}px)`,
    );
  });

  it("scrolls to selectedId when it arrives in notes (selectedIndex transitions -1 -> >= 0)", async () => {
    const scrollToSpy = vi.fn(function (
      this: HTMLElement,
      opts?: ScrollToOptions | number,
      y?: number,
    ) {
      const nextTop =
        typeof opts === "number" ? (y ?? 0) : (opts?.top ?? this.scrollTop);
      this.scrollTop = nextTop;
      queueMicrotask(() => {
        this.dispatchEvent(new Event("scroll"));
      });
    });
    const origScrollTo = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollTo",
    );
    const origScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollHeight",
    );
    const origClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: scrollToSpy,
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.classList.contains("shell-list-scroll")) return 0;
        const inner = this.firstElementChild as HTMLElement | null;
        return Number.parseFloat(inner?.style.height ?? "0") || 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("shell-list-scroll") ? 600 : 0;
      },
    });

    try {
      const full = many(60);
      const target = full[45] as Note;
      const subset = full.slice(0, 3);

      // Initially target is NOT in notes (selectedIndex === -1).
      const { rerender } = render(
        <List notes={subset} selectedId={target.id} visible={true} />,
      );
      await waitFor(() => {
        expect(rows().length).toBe(3);
      });
      expect(screen.queryByText(target.title)).toBeNull();
      scrollToSpy.mockClear();

      // Now the full list arrives containing target at index 45 (same selectedId).
      rerender(<List notes={full} selectedId={target.id} visible={true} />);

      // scrollToIndex brings row 45 into the rendered virtual window.
      await waitFor(() => {
        expect(screen.getByText(target.title)).toBeTruthy();
      });
      expect(scrollToSpy).toHaveBeenCalled();
      const selectedOption = rows().find(
        (r) => r.getAttribute("aria-selected") === "true",
      );
      expect(selectedOption?.textContent).toContain(target.title);
    } finally {
      if (origScrollTo) {
        Object.defineProperty(HTMLElement.prototype, "scrollTo", origScrollTo);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
      }
      if (origScrollHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          "scrollHeight",
          origScrollHeight,
        );
      }
      if (origClientHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          "clientHeight",
          origClientHeight,
        );
      }
    }
  });
});
