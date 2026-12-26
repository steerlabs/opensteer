import { createContext } from "react";

/**
 * What the app says while it shows what it saved and its Host has yet to answer. Sending, Stop,
 * dictating and Voice are off until then; null once the Host has answered.
 */
export const HostToComeContext = createContext<string | null>(null);
