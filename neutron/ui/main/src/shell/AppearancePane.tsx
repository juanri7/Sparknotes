/**
 * S19, Settings → Appearance (CAP-19, DF-2; EXPERIENCE.md Appearance
 * Settings). Text size (five steps), density and theme. Every change applies
 * on the next frame, through the `data-*` attributes `MainRootV2` sets from
 * settings, and is written with `settings.update`; the page says "Saved
 * automatically" (in the header). `←/→` move a control, `Mod+0` puts the text
 * size back to M. The preview shows the inbox, a reader and the save moment
 * at the chosen size, using the same tokens as the real surfaces.
 */
import { useEffect, useRef } from "react";
import { Companion } from "@neutron/ui-companion";
import { bindingMatches } from "../keymap.js";
import type { ResolvedAppearance, SettingsPatch, Theme } from "./appearance.js";
import { RadioGroup } from "./controls.js";
import { RowContent } from "./InboxList.js";
import type { Density } from "./rows.js";
import { DEFAULT_STEP, TEXT_STEPS, type TextStep } from "./textSteps.js";

/** "Aa" specimen sizes per stop (DESIGN.md text-size-control), weight 900. */
const SPECIMEN = [14, 18, 22, 27, 34];

/** The period is 0.44 of the word (DESIGN.md save moment): Mur's box scales with the step. */
const PERIOD = 0.44;

const DENSITIES: readonly {
  value: Density;
  label: string;
  caption: string;
}[] = [
  { value: "comfortable", label: "Comfortable", caption: "2 lines · 68 px" },
  { value: "compact", label: "Compact", caption: "1 line · 36 px" },
];

const THEMES: readonly { value: Theme; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

const RESET: SettingsPatch = { appearance: { textStep: DEFAULT_STEP } };

function Preview({ step }: { step: TextStep }): React.JSX.Element {
  return (
    <section className="shell-preview" aria-label="Preview">
      <p className="shell-preview-caption">
        <span className="shell-status-label">PREVIEW</span>
        Your inbox, a reader and a save moment at this size.
      </p>
      <div className="shell-preview-body" aria-hidden="true">
        <div className="shell-preview-list">
          <div className="shell-row">
            <RowContent
              title="Onboarding interview — Maya"
              body="She never found the tray icon. Expected…"
              date="2m"
              tags={[]}
              selected={false}
            />
          </div>
          <div className="shell-row shell-row-selected">
            <RowContent
              title="Q4 pricing thoughts"
              body="Per-seat feels wrong for a solo tool…"
              date="1h"
              tags={["pricing", "strategy"]}
              selected
            />
          </div>
          <div className="shell-row">
            <RowContent
              title="Golf trip — Cabo Rojo"
              body="Book tee times for Sat 7:40."
              date="Yesterday"
              tags={[]}
              selected={false}
            />
          </div>
        </div>
        <div className="shell-preview-reader">
          <div className="shell-moment">
            Saved
            <span className="shell-moment-stop">
              <Companion
                state="happy"
                size={Math.round(step.moment * PERIOD)}
              />
            </span>
          </div>
          <p className="shell-moment-meta">N° 0143 · filed to Inbox</p>
          <p className="shell-preview-title">Q4 pricing thoughts</p>
          <p className="shell-preview-text">
            Per-seat feels wrong for a solo tool. What if Pro = sync + AI
            credits, and the free tier stays local?
          </p>
        </div>
      </div>
    </section>
  );
}

export function AppearancePane({
  appearance,
  update,
}: {
  appearance: ResolvedAppearance;
  update: (patch: SettingsPatch) => void;
}): React.JSX.Element {
  const { textStep, density, theme } = appearance;
  const updateRef = useRef(update);
  updateRef.current = update;

  // Mod+0 resets the text size, wherever focus is on this page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.shiftKey) return;
      if (!bindingMatches({ label: "Mod+0", key: "0", mod: true }, e)) return;
      e.preventDefault();
      updateRef.current(RESET);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  return (
    <div className="shell-appearance">
      <div className="shell-appearance-top">
        <section className="shell-textsize">
          <div className="shell-section-head">
            <h2 className="shell-section-title">Text size</h2>
            <span className="shell-status-label" role="status">
              STEP {textStep.step} OF 5 · {textStep.name}
            </span>
          </div>
          <p className="shell-help">
            Scales every size, from list rows to the big moments. Reading line
            length stays at 68 characters at every step.
          </p>
          <RadioGroup
            label="Text size"
            className="shell-textsize-track"
            optionClassName="shell-textsize-stop"
            value={textStep.step}
            options={TEXT_STEPS.map((s) => ({
              value: s.step,
              label: `${s.name}, ${String(s.body)} px`,
              content: (
                <>
                  <span
                    className="shell-textsize-aa"
                    style={{ fontSize: SPECIMEN[s.step - 1] }}
                    aria-hidden="true"
                  >
                    Aa
                  </span>
                  <span className="shell-textsize-mark" aria-hidden="true" />
                  <span className="shell-textsize-name" aria-hidden="true">
                    {s.name}
                  </span>
                  <span className="shell-textsize-px" aria-hidden="true">
                    {s.body} px
                  </span>
                </>
              ),
            }))}
            onChange={(step) => {
              update({ appearance: { textStep: step } });
            }}
          />
        </section>
        <div className="shell-appearance-side">
          <section>
            <h2 className="shell-section-title">Density</h2>
            <RadioGroup
              label="Density"
              className="shell-segmented shell-segmented-density"
              optionClassName="shell-segment"
              value={density}
              options={DENSITIES.map((d) => ({
                value: d.value,
                label: `${d.label}, ${d.caption}`,
                content: (
                  <>
                    <strong>{d.label}</strong>
                    <span>{d.caption}</span>
                  </>
                ),
              }))}
              onChange={(value) => {
                update({ appearance: { density: value } });
              }}
            />
          </section>
          <section>
            <h2 className="shell-section-title">Theme</h2>
            <RadioGroup
              label="Theme"
              className="shell-segmented shell-segmented-theme"
              optionClassName="shell-segment"
              value={theme}
              options={THEMES.map((t) => ({
                value: t.value,
                label: t.label,
                content: <strong>{t.label}</strong>,
              }))}
              onChange={(value) => {
                update({ appearance: { theme: value } });
              }}
            />
          </section>
        </div>
      </div>
      <Preview step={textStep} />
    </div>
  );
}
