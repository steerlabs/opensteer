import { HomeAddressBook } from "../apps/host/src/browser/home-addresses.js";
import type { StoreFixture } from "../packages/database/src/store.integration.test-support.js";
import type { TabStore } from "../packages/database/src/tab-store.js";
import type { BrowserService } from "../apps/host/src/browser/browser-service.js";
import { AgentWorkService } from "../apps/host/src/agent-work/agent-work-service.js";
import { BrowserScriptService } from "../apps/host/src/browser-use/browser-script-service.js";
import {
  BrowserScriptConfinement,
  BrowserToolHandlers,
} from "../apps/host/src/mcp/handlers/browser.js";
import { serveMcp } from "../apps/host/src/mcp/connection-caller.test-support.js";
import {
  placeChanges,
  type AgentPlaceChange,
} from "../apps/host/src/agent-work/agent-live-work.test-support.js";
import {
  authorizeTabActor,
  authorizeTabTarget,
  canReadTab,
  readableTabWork,
} from "../apps/host/src/tabs/tab-authority.js";
import { TabService } from "../apps/host/src/tabs/tab-service.js";

export function directBrowser(
  fixture: StoreFixture,
  browser: BrowserService,
  rows: TabStore,
  holdMs = 0,
) {
  const { store } = fixture;
  const unexpected = async () => {
    throw new Error("This test uses only browser tabs.");
  };
  const tabs = new TabService({
    store: rows,
    devices: store,
    pages: browser.pageTabs,
    nativeTargets: {
      resolveWindow: unexpected,
      windowState: unexpected,
      phoneState: unexpected,
      openOwnerView: unexpected,
      closeOwnerViews: unexpected,
      onTargetAcquired: () => () => {},
    },
    plugins: { page: unexpected, pages: unexpected },
    computer: async () => ({ name: "Browser Device", connected: true, removed: false }),
    canRead: canReadTab,
    readableWork: readableTabWork,
    authorize: authorizeTabTarget,
    authorizeMembership: authorizeTabActor,
    onError: (error) => {
      throw error;
    },
  });
  const confinement = new BrowserScriptConfinement();
  const changes: AgentPlaceChange[] = [];
  const scripts = new BrowserScriptService({
    browser,
    store,
    tabs: confinement.tabs(tabs),
    workingIn: (bindingId, tabId) => agentWork.liveWork.note(bindingId, tabId),
  });
  const agentWork = new AgentWorkService({
    store,
    holdMs,
    onLiveWork: placeChanges((_ownerId, notice) => changes.push(notice)),
    resetBinding: (id, revision) => scripts.resetBrowserScriptsForBinding(id, revision),
    releaseBindingPlaces: (id) => browser.releaseHolds(id),
    pruneBindingTabs: (...args) => browser.pruneBindingTabs(...args),
  });
  return {
    agentWork,
    changes,
    serve: async (homeUrl: string, browserUpgrades: import("node:http").Server) => {
      // The MCP listener is a second route to this Home. Its upgrades use the real ticket route.
      const canonicalOrigin = new URL(homeUrl.replace(/^ws/u, "http"));
      const book = new HomeAddressBook({
        canonicalOrigin,
        listenPort: Number(canonicalOrigin.port),
        personalRemoteAccess: true,
        readRoute: async () => null,
      });
      const remote = await serveMcp(fixture, {
        browserUpgrades,
        browser: new BrowserToolHandlers({
          agentWork,
          tabs,
          scripts,
          confinement,
          profiles: (owner) => browser.listProfiles(owner),
          requireDevice: (runnerId) => store.requireSelfDeviceId(runnerId),
          issueTicket: (input) => browser.issueStandardCdpTicket(input),
          browserConnectionOrigin: (origin) => book.browserConnectionOrigin(origin),
        }),
      });
      book.publish(remote.origin);
      return remote;
    },
    close: async () => {
      agentWork.shutdown();
      await scripts.close();
      tabs.dispose();
    },
  };
}
