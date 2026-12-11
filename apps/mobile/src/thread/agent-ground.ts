import { createContext } from "react";
import { color } from "../theme.js";

/**
 * The ground under a trace: the page's own, or a sheet's raised surface. A
 * mark's status dot is cut out of it, a group's page marks are ringed in it,
 * and a shimmer's veil is drawn in it.
 */
export const AgentGround = createContext<string>(color.background);
