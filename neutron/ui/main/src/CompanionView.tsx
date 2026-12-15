/**
 * The Companion destination (DESIGN.md > Companion): a header with your level
 * and Edition, a Mur | Collection tab bar, and the tab's panel. The stats come
 * in as `counts` because `MainRootV2` owns them (the footer reads the same).
 * `1` and `2` switch tabs and `C` opens Share, unless you're typing.
 */
import { useEffect, useState } from "react";
import type { Settings } from "@neutron/contracts";
import { MedalIcon, roman } from "@neutron/ui-companion";
import type { ShellHost } from "./host.js";
import { isTextField } from "./keymap.js";
import type { SettingsPatch } from "./shell/appearance.js";
import { Banner, Header } from "./shell/chrome.js";
import { CollectionTab } from "./companion/CollectionTab.js";
import { MurTab } from "./companion/MurTab.js";
import {
  ShareDialog,
  cardCache,
  githubRemembered,
  paintCard,
} from "./companion/ShareDialog.js";
import { cardFor } from "./companion/shareData.js";
import {
  levelNow,
  type CompanionCounts,
} from "./companion/useCompanionStats.js";
import "./shell/panes.css";
import "./companion/companion.css";

export type CompanionTab = "mur" | "collection";

export function CompanionView({
  host,
  settings,
  update,
  tab,
  onTab,
  onStartEdition,
  counts: { stats, error, retry },
  share,
}: {
  host: ShellHost;
  settings: Settings | null;
  update: (patch: SettingsPatch) => Promise<void> | void;
  tab: CompanionTab;
  onTab: (t: CompanionTab) => void;
  /** The Start button on the Collection tab: open the next Edition's dialog. */
  onStartEdition: () => void;
  counts: CompanionCounts;
  /** What a share says when it lands. Absent where there's no clipboard path yet (macOS): no button, no `C`. */
  share?: { onCopied: () => void } | undefined;
}): React.JSX.Element {
  const prestige = settings?.prestige ?? 0;
  const level = stats ? levelNow(stats, prestige) : null;

  const [sharing, setSharing] = useState(false);
  // Cards made this visit: hovering Share starts one, and the preview picks it up.
  const [paint] = useState(() => cardCache(paintCard));
  // The card shows the stats, so Share waits for them.
  const canShare = share !== undefined && settings !== null && stats !== null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        isTextField(e.target)
      ) {
        return;
      }
      if (e.key === "1") onTab("mur");
      else if (e.key === "2") onTab("collection");
      else if ((e.key === "c" || e.key === "C") && canShare) setSharing(true);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [onTab, canShare]);

  return (
    <>
      <Header
        title="Companion"
        badges={
          <>
            {level !== null && (
              <span className="shell-count">{`Level ${String(level)}`}</span>
            )}
            <span className="shell-count cp-edition">
              {prestige > 0 && <MedalIcon n={prestige} className="cp-medal" />}
              {`Edition ${roman(prestige + 1)}`}
            </span>
          </>
        }
      />
      {/* Focusable so focus has a home when a card or button that had it leaves. */}
      <div className="cp" tabIndex={-1}>
        <div className="cp-bar">
          <div className="pane-tabs" role="tablist" aria-label="Companion">
            <button
              type="button"
              role="tab"
              id="cp-tab-mur"
              className="pane-tab"
              aria-selected={tab === "mur"}
              aria-controls="cp-panel"
              aria-keyshortcuts="1"
              onClick={() => {
                onTab("mur");
              }}
            >
              Mur
            </button>
            <button
              type="button"
              role="tab"
              id="cp-tab-collection"
              className="pane-tab"
              aria-selected={tab === "collection"}
              aria-controls="cp-panel"
              aria-keyshortcuts="2"
              onClick={() => {
                onTab("collection");
              }}
            >
              Collection
              {level !== null && (
                <span className="pane-tab-count">{`${String(level)}/10`}</span>
              )}
            </button>
          </div>
          <span className="cp-rule">
            1 note = 1 pt · 1 finished action = 5 pts
          </span>
        </div>
        {error !== null && (
          <Banner
            alert
            label="Couldn't count your points."
            cause="Your companion is unchanged."
            detail={error}
            action={{ label: "Retry", run: retry }}
          />
        )}
        {/* The key replays the settle on a switch. */}
        <div
          key={tab}
          className={`cp-panel cp-${tab}`}
          role="tabpanel"
          id="cp-panel"
          aria-labelledby={`cp-tab-${tab}`}
        >
          {tab === "mur" && (
            <MurTab
              stats={stats}
              settings={settings}
              update={update}
              onCollection={() => {
                onTab("collection");
              }}
              onShare={
                share && settings
                  ? () => {
                      setSharing(true);
                    }
                  : undefined
              }
              onSharePrepare={
                share && settings && stats
                  ? () => {
                      void paint(cardFor(settings, stats), githubRemembered());
                    }
                  : undefined
              }
            />
          )}
          {tab === "collection" && (
            <CollectionTab
              stats={stats}
              settings={settings}
              update={update}
              onStartEdition={onStartEdition}
            />
          )}
        </div>
      </div>
      {sharing && share && settings && stats && (
        <ShareDialog
          host={host}
          card={cardFor(settings, stats)}
          paint={paint}
          onCopied={() => {
            setSharing(false);
            share.onCopied();
          }}
          onClose={() => {
            setSharing(false);
          }}
        />
      )}
    </>
  );
}
