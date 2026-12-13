/*
 * The phones a frames test lays a screen out on. The smallest is the narrowest phone the app
 * supports, which no simulator in the walk's VM offers: a frames test is the only check it has.
 * iPhone Duo is the inner screen the walk measured, its vertical bar standing at the right.
 * Text sizes run from the default to the largest the walk's simulator reported (3.571).
 */
export interface LayoutPhone {
  readonly name: string;
  readonly window: { readonly height: number; readonly width: number };
  /** The navigation bar's height over the screen, as `useHeaderHeight` reports it. */
  readonly header: number;
  readonly insets: {
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
    readonly top: number;
  };
}

export const layoutPhones: readonly LayoutPhone[] = [
  {
    name: "the smallest phone",
    window: { height: 568, width: 320 },
    header: 64,
    insets: { bottom: 0, left: 0, right: 0, top: 20 },
  },
  {
    name: "iPhone Duo beside its vertical bar",
    window: { height: 678, width: 466 },
    header: 72,
    insets: { bottom: 20, left: 0, right: 84, top: 0 },
  },
];

/** The default text size and the largest one the app is read at. */
export const layoutTextSizes = [1, 3.571] as const;

/**
 * Panes a screen with a centred stage is also laid out in: the common phones between the smallest
 * and iPhone Duo, iPhone Duo unfolded, and a tablet's pane beside its docked sidebar. Each is the
 * pane the screen is drawn in, not a whole window; the header is the bar over it. They join
 * `layoutPhones` only where a screen's layout depends on how wide or tall its pane is.
 */
export const layoutPanes: readonly LayoutPhone[] = [
  ...layoutPhones,
  {
    name: "a 4.7-inch phone",
    window: { height: 667, width: 375 },
    header: 64,
    insets: { bottom: 0, left: 0, right: 0, top: 20 },
  },
  {
    name: "a 6.1-inch phone",
    window: { height: 852, width: 393 },
    header: 113,
    insets: { bottom: 34, left: 0, right: 0, top: 59 },
  },
  {
    name: "a 6.3-inch phone",
    window: { height: 874, width: 402 },
    header: 116,
    insets: { bottom: 34, left: 0, right: 0, top: 62 },
  },
  {
    name: "iPhone Duo unfolded",
    window: { height: 1000, width: 704 },
    header: 74,
    insets: { bottom: 20, left: 0, right: 0, top: 24 },
  },
  {
    name: "a tablet's pane beside its sidebar",
    window: { height: 820, width: 860 },
    header: 74,
    insets: { bottom: 20, left: 0, right: 0, top: 24 },
  },
];

/** iPhone Duo unfolded inner screen when UIKit reports its 82pt top status band and 44pt bar row. */
export const duoUnfoldedStatusBand = {
  bottomBarInset: 14,
  header: 82,
  insets: { bottom: 20, left: 0, right: 0, top: 82 },
  name: "iPhone Duo unfolded (status band)",
  topBar: { bottom: 0, left: 0, right: 122, top: 28 },
  window: { height: 1000, width: 704 },
} as const;
