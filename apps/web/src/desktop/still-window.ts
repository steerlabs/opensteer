import { hostsDeployment } from "@opensteer/client/computers";
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useLayoutEffect, type ReactNode } from "react";

/** After this the window says what is so. */
const longestMs = 60_000;

let letGo: (() => void) | null = null;

/** What is under the last picture, at once: the person did something else meanwhile. */
export const showWindow = () => letGo?.();

/** The app, which keeps the window still if a switch takes it off the screen. */
export function StillWindow({
  children,
  client,
}: {
  readonly children: ReactNode;
  /** Null while the app needs the person, even if its old Host goes away now. */
  readonly client: HostClient | null;
}) {
  // A layout effect ends while the app is still on the screen.
  useLayoutEffect(() => (client ? keepWindowStill(client) : showWindow()), [client]);
  return children;
}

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
  const leave = client.subscribe(look);
  return () => {
    leave();
    if (rested) hold();
  };
}

/** What the app's pages are drawn from: without it they would be empty, or say what isn't so. */
const drawnFrom = ["machine", "environment", "harness", "harness-catalog"] as const;
const answers = ({ connection, loadedResources, machines, session }: HostSnapshot) =>
  connection === "connected" &&
  session === "authenticated" &&
  drawnFrom.every((kind) => loadedResources.includes(kind)) &&
  // Its Home answers before the main computer itself is there, which would read as asleep.
  machines.every((machine) => !hostsDeployment(machine) || machine.status === "online");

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
