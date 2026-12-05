import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { HttpHostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { placeList } from "@opensteer/client/host";
import { useRunPlacePicture } from "@opensteer/client/react";
import { createId, type TabId } from "@opensteer/core";
import { browserClientLifecycle } from "../host/browser-lifecycle.js";
import { pageVisible } from "../page-visibility.js";
import { Viewfinder } from "../components/workspace/viewfinder.js";
import { registerMediaPictureSource } from "../components/browser/browser-picture.js";
import { mockPictureSource } from "../components/browser/mock-picture-source.js";
import {
  RunPlacePictureScope,
  useDisplayDecoding,
} from "../components/workspace/run-place-picture.js";
import { OwnerView } from "../components/workspace/owner-view.js";
import { approvedAppTarget } from "@opensteer/client/host";
import { WorkspaceProvider } from "../components/workspace/workspace-context.js";
import { useWorkspaceNavigation } from "../components/workspace/navigation.js";
import { TabCloserProvider } from "../components/workspace/tab-closer.js";
import { ToastProvider } from "../components/toast.js";

const events: string[] = [];
const counts = {
  captures: 0,
  openDisplays: 0,
  retains: 0,
  releases: 0,
  renewals: 0,
  finderRetains: 0,
  finderReleases: 0,
};
let dispose: (() => void) | null = null;
let documentVisible = true;
// A lock must work even when Chromium still says the document is visible.
Object.defineProperty(document, "visibilityState", {
  get: () => (documentVisible ? "visible" : "hidden"),
});
const root = createRoot(document.body.appendChild(document.createElement("div")));

const smoke = {
  async start(origin: string, sessionId: string, surfaceId: string) {
    const client = new HttpHostClient({
      baseUrl: origin,
      lifecycle: browserClientLifecycle(),
    });
    let activatedSurface = false;
    const stopBind = client.subscribe(() => {
      if (activatedSurface) return;
      const snapshot = client.getSnapshot();
      if (
        snapshot.session === "authenticated" &&
        snapshot.tabs.rows.has(surfaceId as unknown as TabId)
      ) {
        activatedSurface = true;
        void client.activateTab(surfaceId as unknown as TabId);
      }
    });
    await client.load();
    const control = client.retainBrowserViewer(sessionId, surfaceId);
    const watch = client.retainBrowserWatch(sessionId, surfaceId);
    const owner = new MockHostClient({ latencyMs: 0, lifecycle: browserClientLifecycle() });
    // As the app's mock mode does: the mock Home's pictures take the media viewer's path.
    registerMediaPictureSource(owner, mockPictureSource(owner));
    await owner.load();
    const approved = (await owner.listApprovedComputerApps()).find(
      (entry) => entry.target.kind === "app",
    );
    if (!approved) throw Error("No fixture app is approved.");
    const windowTab = await owner.openTab(approvedAppTarget(approved));
    const viewer = await owner.activateTab(windowTab.tabId);
    if (viewer.kind !== "window") throw Error("Expected a Mac owner view.");
    const view = viewer.view;
    const snapshot = owner.getSnapshot();
    const finderPlace = placeList(snapshot).find((place) => place.kind === "page");
    const finderThread = snapshot.threads.find((thread) => thread.purpose === "task");
    if (!finderPlace || !finderThread) throw Error("No fixture browser viewfinder exists.");
    const pageViewer = await owner.activateTab(finderPlace.tab.tabId);
    if (pageViewer.kind !== "page") throw Error("Expected a page viewer.");
    const finder = {
      place: {
        placeKey: finderPlace.key,
        kind: "page" as const,
        destination: finderPlace.destination,
        pageSession: pageViewer.sessionId,
        target: {
          kind: "browser" as const,
          sessionId: pageViewer.sessionId,
          surfaceId: pageViewer.surfaceId,
        },
        title: finderPlace.title,
        site: finderPlace.site,
      },
      runId: createId("run"),
      threadId: finderThread.id,
    };
    const finderOrigin =
      finderPlace.tab.kind === "page" && finderPlace.tab.url
        ? new URL(finderPlace.tab.url).origin
        : null;
    owner.enterPlace(finder.runId, finder.threadId, {
      place: { kind: "browser", sessionId: pageViewer.sessionId, surfaceId: finderPlace.tab.tabId },
      title: finderPlace.title,
      site: finderOrigin,
    });
    const retainWatch = owner.retainBrowserWatch;
    Object.defineProperty(owner, "retainBrowserWatch", {
      value: (...args: Parameters<typeof retainWatch>) => {
        counts.finderRetains++;
        const release = retainWatch(...args);
        return () => {
          counts.finderReleases++;
          release();
        };
      },
    });
    const lifecycle = owner.subscribeLifecycle;
    Object.defineProperty(owner, "subscribeLifecycle", {
      value: (listener: Parameters<typeof lifecycle>[0]) => {
        events.push("lifecycle-subscribed");
        return lifecycle((event) => {
          events.push(`lifecycle:${event}`);
          listener(event);
        });
      },
    });
    const capture = owner.connectComputerDisplay.bind(owner);
    const retain = owner.retainComputerView;
    const dispatch = owner.rpc["commands.dispatch"];
    Object.defineProperty(owner, "connectComputerDisplay", {
      value: (...args: Parameters<typeof capture>) => {
        counts.captures++;
        const socket = capture(...args);
        counts.openDisplays++;
        socket.addEventListener("close", ({ code }) => {
          counts.openDisplays--;
          events.push(`display-close:${code}`);
        });
        return socket;
      },
    });
    Object.defineProperty(owner, "retainComputerView", {
      value: (...args: Parameters<typeof retain>) => {
        counts.retains++;
        const held = retain(...args);
        return {
          ...held,
          release: () => {
            counts.releases++;
            held.release();
          },
        };
      },
    });
    Object.defineProperty(owner.rpc, "commands.dispatch", {
      value: (...args: Parameters<typeof dispatch>) => {
        if (args[0].type === "computer.view.renew") counts.renewals++;
        return dispatch(...args);
      },
    });
    function Finder() {
      const decoding = useDisplayDecoding(true);
      const picture = useRunPlacePicture(
        owner,
        finder.threadId,
        finder.runId,
        true,
        decoding !== null,
      );
      return (
        <RunPlacePictureScope
          decoding={decoding}
          enabled
          hostClient={owner}
          picture={picture}
          threadId={finder.threadId}
        >
          <Viewfinder hostClient={owner} place={finder.place} threadId={finder.threadId} />
        </RunPlacePictureScope>
      );
    }
    function Owner() {
      const snapshot = owner.getSnapshot();
      const nav = useWorkspaceNavigation({
        deploymentId: snapshot.deploymentId,
        userId: snapshot.user?.id ?? null,
      });
      return (
        <WorkspaceProvider attention={0} nav={nav} openDrawer={() => undefined}>
          <TabCloserProvider hostClient={owner}>
            <Finder />
            <OwnerView
              machineId={view.machineId}
              marks={null}
              hostClient={owner}
              hostConnected
              leading={null}
              onReopen={async () => {
                await owner.activateTab(windowTab.tabId);
              }}
              phone={false}
              place={null}
              source={{ kind: "owner-view", viewId: view.viewId, generation: view.generation }}
              trailing={null}
            />
          </TabCloserProvider>
        </WorkspaceProvider>
      );
    }
    root.render(
      <MemoryRouter>
        <ToastProvider>
          <Owner />
        </ToastProvider>
      </MemoryRouter>,
    );
    dispose = () => {
      root.unmount();
      stopBind();
      control();
      watch();
      client.dispose();
      owner.dispose();
    };
  },
  snapshot: () => ({ visible: pageVisible(), documentVisible, ...counts, events: [...events] }),
  documentVisible(visible: boolean) {
    documentVisible = visible;
    document.dispatchEvent(new Event("visibilitychange"));
  },
  stop: () => dispose?.(),
};
Object.assign(window, { idleLifecycleSmoke: smoke });
