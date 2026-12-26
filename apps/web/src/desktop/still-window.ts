import type { HostClient, HostSnapshot } from "@opensteer/client/host";

/** After this the window says what is so. */
const longestMs = 60_000;

let letGo: (() => void) | null = null;

/**
 * When Opensteer switches computers, a few seconds pass between the one that has gone and the next
 * one that answers, and this window would run through every screen of finding, opening and
 * confirming one. Nobody has to do anything meanwhile, so it keeps its last picture, which says
 * that Opensteer switches, until the app is up again.
 */
export function keepWindowStill(client: Pick<HostClient, "getSnapshot" | "subscribe">): () => void {
  let rested = false;
  const look = () => {
    const snapshot = client.getSnapshot();
    if (answers(snapshot)) {
      if (letGo) requestAnimationFrame(() => letGo?.());
      rested = snapshot.mainComputer?.state === "moving";
    } else if (rested) {
      rested = false;
      hold();
    }
  };
  look();
  return client.subscribe(look);
}

const answers = ({ connection, session }: HostSnapshot) =>
  connection === "connected" && session === "authenticated";

function hold(): void {
  if (letGo) return;
  const still = document.createElement("div");
  still.className = "still-window";
  still.inert = true;
  // Open dialogs lie beside the app, and are in the picture too.
  still.append(...[...document.body.children].map((child) => child.cloneNode(true)));
  const [shown, kept] = [document.body, still].map((one) => [
    ...one.querySelectorAll<HTMLElement>("*"),
  ]);
  document.body.append(still);
  // A copy starts at the top, and with an empty field.
  shown!.forEach((from, index) => {
    const to = kept![index]!;
    if (from.scrollTop) to.scrollTop = from.scrollTop;
    if (from instanceof HTMLTextAreaElement) (to as HTMLTextAreaElement).value = from.value;
  });
  const timer = setTimeout(() => letGo?.(), longestMs);
  letGo = () => {
    clearTimeout(timer);
    letGo = null;
    still.remove();
  };
}
