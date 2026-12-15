/**
 * The empty store (EXPERIENCE.md State Patterns; gallery-empty-state.png):
 * Mur at 190px, the headline, the actual bound hotkey and the key loop. It
 * takes the place of the list and the reader.
 */
import { Companion } from "@neutron/ui-companion";
import { murSizes } from "@neutron/ui-tokens";
import { Keycap } from "./chrome.js";

export function EmptyState({
  hotkey,
  commandsKey,
}: {
  /** The bound capture hotkey as it should read on a keycap. */
  hotkey: string;
  commandsKey: string;
}): React.JSX.Element {
  return (
    <div className="shell-empty">
      <Companion size={murSizes.emptyState} />
      <h2 className="shell-empty-title">Nothing here yet.</h2>
      <p className="shell-empty-line">
        Press <kbd className="shell-keycap">{hotkey}</kbd> anywhere. Your first
        thought lands here.
      </p>
      <p className="shell-empty-loop">
        <span>
          <Keycap keys={[hotkey]} /> Capture
        </span>
        <span>
          <Keycap keys={[commandsKey]} /> Commands
        </span>
      </p>
    </div>
  );
}
