import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useHostSelectorWhen } from "@opensteer/client/react";
import { useEffect, useState } from "react";

/** After this the window says what is so. */
const longestMs = 60_000;

const word = ({ connection, mainComputer }: HostSnapshot) =>
  connection === "connected" ? (mainComputer?.state === "moving" ? "rests" : "stays") : null;

/**
 * Whether Opensteer is on its way from one computer to another, as this window saw it begin: its
 * Home said that it rests for that, or this computer hands it over. Then, for a minute at most,
 * nothing it can't reach is out of reach, and nobody has to do anything. Over once a Home answers.
 */
export function useSwitchingAway(client: HostClient | null, handsOver: boolean): boolean {
  const said = useHostSelectorWhen(client, true, word, null);
  const [away, setAway] = useState(false);
  const begins = handsOver || said === "rests";
  useEffect(() => {
    if (begins || said === "stays") {
      setAway(begins);
      return;
    }
    if (!away) return;
    const timer = setTimeout(() => setAway(false), longestMs);
    return () => clearTimeout(timer);
  }, [away, begins, said]);
  return begins || away;
}
