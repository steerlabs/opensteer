import { space } from "../theme.js";
import { pillHeight } from "./pill-room.js";

export { pillHeight };

/**
 * Room a transcript leaves under its bar for the pill, kept whether or not the
 * pill shows: the newest words are never under it, and nothing moves when it comes.
 */
export const pillRowClearance = pillHeight + space[8];
