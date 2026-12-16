import { StyleSheet } from "react-native";
import { space, touchTarget } from "../theme.js";

/**
 * Shared dimensional constants for the bottom chrome row and upright rail capsules
 * (`TabDock`, `PageRail`, `Toolbar`, `AddressEditor`). Kept apart from hook modules so
 * toolbar primitives do not transitively pull in safe-area or screen-layout hooks.
 */

/** The hairline rim every glass piece in the row is drawn with, as the composer's capsule is. */
export const bottomBarRim = StyleSheet.hairlineWidth;

/**
 * A resting field's height, rim included: 48 points inside its hairline rim, a 44-point control
 * with two points of glass around it, as the composer's capsule.
 */
export const bottomBarHeight = 48 + 2 * bottomBarRim;

/** The browser toolbar and its editor share the same gap above this row. */
export const bottomToolbarHeight = bottomBarHeight + space[6];

/** Each place's square in the dock or rail capsule, a full touch target. */
export const tabDockItem = touchTarget;

/** The glass around the dock's items, inside its rim: 48 points less the 44-point target, halved. */
export const tabDockInset = 2;

/** The dock or rail capsule's long side: two items, the glass at either end and its rim. */
export const tabDockLength = tabDockInset * 2 + tabDockItem * 2 + bottomBarRim * 2;
