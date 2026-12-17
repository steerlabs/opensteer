import { pinnedTabIds, refused, type OpensteerError } from "@opensteer/core";
import type { TabId, TabLayout } from "@opensteer/core";
import type { TabActor } from "./ports.js";

/**
 * A pin is the person's: an agent works in the tab, and leaves it open, pinned and where it is.
 * The tab tools and a script's own close of its page are refused in the same words.
 */
export function pinnedTabRefusal(act: "close" | "move"): OpensteerError {
  return refused(
    "forbidden",
    `The person pinned this tab, so only they can ${act} it.`,
    "Leave it as it is and go on. You can still work in it.",
  );
}

/** The tabs this actor may work in but not close, move or unpin. */
export function keptPins(actor: TabActor, layout: TabLayout): ReadonlySet<TabId> {
  return new Set(actor.kind === "person" ? [] : pinnedTabIds(layout));
}
