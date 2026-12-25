import { createContext } from "react";

/**
 * What the app says while it shows what it saved and its Host has yet to answer: it can be read,
 * moved about in and written in, and nothing in it acts. Null once the Host has answered.
 */
export const HostToComeContext = createContext<string | null>(null);
