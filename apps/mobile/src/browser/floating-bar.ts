/**
 * How a page's bar behaves, as the platform's own browser's does: it floats over the page,
 * shrinks while the person reads down and returns when they head back up or reach either end.
 * iPhone and Android share these decisions. A page on this phone reports its own scroll; a page
 * streamed from elsewhere reports only how far the person scrolled it.
 */

/** How far the person reads one way before the bar changes. */
const travel = 24;
/** Within this of either end, the bar is shown. */
const endSlop = 8;

/**
 * Whether a page has its bar float over it. Every unpaired page, on this phone or
 * streamed from elsewhere, floats and collapses on scroll across all screen sizes;
 * beside its conversation the bar stays standing so both panes keep a steady head.
 */
export function barFloats(page: { readonly paired: boolean }): boolean {
  return !page.paired;
}

export interface BarScroll {
  readonly shrunk: boolean;
  /** Where the page turned last: the furthest it went since the bar last changed. */
  readonly from: number;
}

export const barShown: BarScroll = { from: 0, shrunk: false };

// Worklets capture their helpers at definition time, before later declarations are initialized.
/**
 * The bar after the person's own reading took them to `y`: it shrinks once they have read
 * `travel` down from where they last turned, and returns once they head back as far. A page
 * streamed from elsewhere has only this: this phone hears how far the person scrolled it,
 * never where it is or where it ends, so `y` is the sum of their travel over it.
 */
export function travelBar(state: BarScroll, y: number): BarScroll {
  "worklet";
  if (state.shrunk ? y > state.from : y < state.from) return { from: y, shrunk: state.shrunk };
  return Math.abs(y - state.from) < travel ? state : { from: y, shrunk: !state.shrunk };
}

/**
 * The bar after the page moved to `page.y`. Only the person's own scrolling shrinks or returns
 * it; an agent, a restored position or the keyboard moving the page leaves it as it is, but
 * either end of the page always shows it.
 */
export function nextBar(
  state: BarScroll,
  page: { readonly end: number; readonly person: boolean; readonly y: number },
): BarScroll {
  "worklet";
  const { end, person, y } = page;
  if (y <= endSlop || y >= end - endSlop)
    return state.shrunk || state.from !== y ? { from: y, shrunk: false } : state;
  if (!person) return state.from === y ? state : { from: y, shrunk: state.shrunk };
  return travelBar(state, y);
}

/** What a swipe in from the page's leading edge does: back through the page, else out of the tab. */
export function edgeSwipe(history: { readonly canGoBack: boolean }): "page" | "leave" {
  return history.canGoBack ? "page" : "leave";
}
