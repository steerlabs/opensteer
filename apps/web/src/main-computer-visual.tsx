import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/fraunces/wght.css";
import "./styles/index.css";
import type { DeploymentAccessSnapshot } from "@opensteer/protocol/desktop";
import { createRoot } from "react-dom/client";
import {
  AddThisMacScreen,
  CheckingAccount,
  MainComputerNotice,
  MovingHereScreen,
  OtherAccountScreen,
} from "./components/places/main-computer-entry.js";
import { desktopPreviewBridge } from "./desktop/desktop-preview-bridge.js";
import type { DesktopPlaces } from "./desktop/places-context.js";

/**
 * Visual QA for the Mac app's main-computer screens the mock can't reach by itself: Opensteer
 * moving onto this Mac (each step and each problem), Restore here, Add this Mac, another
 * account's Opensteer, and the one-time notice. `?scenario=` picks one. They stand in front of
 * everything, before any theme of the person's, so they are drawn as the app draws them. Open
 * `/main-computer-visual.html` on the web dev server.
 */
type Standing = NonNullable<DeploymentAccessSnapshot["mainComputer"]>;

const lastSeenAt = new Date(Date.now() - 4 * 24 * 60 * 60_000).toISOString();
const lastBackupAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
const until = new Date(Date.now() + 40 * 60_000).toISOString();
const deploymentId = "dep_00000000-0000-4000-8000-000000000001";
const noFacts = new Map();

const scenarios: Readonly<Record<string, Partial<Standing>>> = {
  "moving-copying": { move: { kind: "change", step: "fetching", until: null, problem: null } },
  "moving-starting": { move: { kind: "change", step: "starting", until: null, problem: null } },
  "moving-sign-in": { move: { kind: "change", step: "adopting", until: null, problem: "sign-in" } },
  "moving-download": {
    move: { kind: "change", step: "fetching", until: null, problem: "download" },
  },
  "moving-space": {
    move: {
      kind: "change",
      step: "fetching",
      until: null,
      problem: "space",
      neededBytes: 2_400_000_000,
    },
  },
  "restore-waiting": { move: { kind: "restore", step: "waiting", until, problem: null } },
  "add-this-mac": {
    here: "none",
    elsewhere: { deploymentId, name: "Tim’s MacBook Pro" },
  } as Partial<Standing>,
  "restore-offer": {
    here: "none",
    restore: {
      computerKind: "mac",
      computerName: "Tim’s MacBook Pro",
      deploymentId,
      lastBackupAt,
      lastSeenAt,
    },
  } as Partial<Standing>,
  "other-account": { here: "other-account", ownerEmail: "tim@example.com" },
  "notice-moved": {
    here: "none",
    notice: { kind: "moved-away", computerName: "your Cloud Computer" },
  } as Partial<Standing>,
};

async function main(): Promise<void> {
  const query = new URLSearchParams(window.location.search);
  const name = query.get("scenario") ?? "moving-copying";
  const bridge = desktopPreviewBridge("?desktop-preview=first-run", true)!;
  const base = await bridge.getDeploymentAccessSnapshot();
  const standing = {
    accountKnown: true,
    elsewhere: null,
    here: "none",
    hereName: "Tim’s MacBook Pro",
    online: true,
    ownerEmail: null,
    ...scenarios[name],
  } as Standing;
  const snapshot = {
    ...base,
    account: {
      ...base.account,
      available: true,
      email: "ada@example.com",
      status: "signed-in",
    },
    mainComputer: standing,
  } as DeploymentAccessSnapshot;
  const places: DesktopPlaces = {
    bridge: { ...bridge, dismissMainComputerNotice: async () => undefined },
    facts: { getSnapshot: () => noFacts, subscribe: () => () => undefined } as never,
    onAddPlace: () => undefined,
    snapshot,
  };
  const screen =
    name.startsWith("moving") || name === "restore-waiting" ? (
      <MovingHereScreen places={places} />
    ) : name === "other-account" ? (
      <OtherAccountScreen places={places} />
    ) : name === "notice-moved" ? (
      // The notice stands over whatever is open; a screen behind it gives it the app's ground.
      <>
        <CheckingAccount />
        <MainComputerNotice places={places} />
      </>
    ) : (
      <AddThisMacScreen places={places} replacing={false} />
    );
  createRoot(document.getElementById("root")!).render(screen);
}

void main();
