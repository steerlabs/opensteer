import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, NavLink, useLocation } from "react-router";
import { useCloudComputerStore } from "@opensteer/client/react";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { useDesktopPlaces } from "../../desktop/places-context.js";
import { useDesktopPointSettings } from "../../desktop/point-store.js";
import { useDesktopTelemetry } from "../../desktop/telemetry-store.js";
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { Icon, type IconName } from "../icon.js";
import { PlaceMenuPlaces } from "../places/place-menu.js";
import {
  settingsGroups,
  settingsItems,
  settingsPlaceDetail,
  type SettingsSection,
} from "./copy.js";
import { useAccessRead } from "../access/editor.js";
import { searchSettings } from "./settings-search.js";
import type { SettingsView } from "./primitives.js";
import { cloudComputerAccountFor } from "./sections/cloud-computer.js";
import { workerAccessView } from "@opensteer/client/computers";
import { linuxWorkspaceTools } from "./sections/linux-workspace.js";

const icons: Record<SettingsSection, IconName> = {
  account: "user",
  ai: "sparkles",
  devices: "devices",
  "external-agents": "agents",
  general: "sliders",
  messaging: "message",
  plugins: "puzzle",
  setup: "check-circle",
  "sign-ins": "key",
};

function SectionLink({ section }: { section: SettingsSection }) {
  return (
    <NavLink
      to={`/settings/${section}`}
      className={({ isActive }) => `settings-navigation__link${isActive ? " is-active" : ""}`}
    >
      <Icon name={icons[section]} />
      {settingsItems[section].label}
    </NavLink>
  );
}

const noSubscription = () => () => {};

/** Observe existing snapshots only. Searching must never start an Account read or poll. */
function useCachedCloudScreen(bridge: OpensteerDesktopBridge | null | undefined) {
  const account = cloudComputerAccountFor(bridge);
  const store = useCloudComputerStore(account);
  const read = () => store?.getSnapshot().screen;
  return useSyncExternalStore(store?.subscribe ?? noSubscription, read, read);
}

function SearchResults({ query }: { query: string }) {
  const { snapshot, desktopBridge, deploymentAccess, hostClient } = useShell();
  const pointSettings = useDesktopPointSettings(desktopBridge?.point);
  const telemetry = useDesktopTelemetry(desktopBridge?.telemetry);
  const access = useAccessRead(hostClient);
  const places = useDesktopPlaces();
  const signedIn = deploymentAccess?.account.status === "signed-in";
  // Desktop watches the Account through its Places bridge before Settings opens.
  const settings = useCachedCloudScreen(signedIn ? desktopBridge : null);
  const cached = useCachedCloudScreen(
    signedIn && settings?.kind === "loading" ? places?.bridge : null,
  );
  const screen = cached ?? settings;
  const workspace = screen?.kind === "computer" ? screen.computer.workspace : undefined;
  const personalLinux = screen?.kind === "computer" && Boolean(screen.computer.personalLinux);
  const { connection, showSshWake } = linuxWorkspaceTools(workspace);
  const results = searchSettings(
    query,
    {
      quietTasks: snapshot.quietTasksAvailable === true && snapshot.quietTaskDays !== null,
      suggestions: snapshot.searchSuggestionsAvailable === true,
      privacy: telemetry?.available === true,
      point: pointSettings?.available === true,
      export: !!hostClient.exportEverything,
      name: !!snapshot.ownerProfile,
      linux: !!workspace && !personalLinux,
      personalLinux: personalLinux && !!workspace && workspace.state !== "available",
      linuxSsh: !!connection,
      linuxSshWake: showSshWake,
      linuxWorkers: Boolean(workspace && workerAccessView(workspace)),
    },
    access.data,
  );
  if (!results.length)
    return (
      <p className="settings-navigation__empty" role="status">
        No settings found
      </p>
    );
  return results.map(({ section, label, suffix }) => {
    const to = `/settings/${section}${suffix ?? ""}`;
    return (
      <Link className="settings-navigation__link" key={to} to={to}>
        <Icon name={icons[section]} />
        <span>
          {label}
          {suffix ? <small>{settingsItems[section].label}</small> : null}
        </span>
      </Link>
    );
  });
}

export function SettingsNavigation({
  view,
  mobile,
  open,
  onOpen,
  onDismiss,
}: {
  view: SettingsView;
  mobile: boolean;
  open: boolean;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const location = useLocation();
  const rail = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const search = query.trim();
  const places = useDesktopPlaces();
  const [switching, setSwitching] = useState(false);
  const { snapshot } = useShell();
  const focusSearch = useRef(false);

  useEffect(() => setQuery(""), [location.key]);

  // Clearing search unmounts the focused result in a separate render. Wait
  // for that commit and leave any focus taken by a deep-linked control alone.
  const showingResults = search.length > 0;
  useLayoutEffect(() => {
    if (!showingResults && document.activeElement === document.body)
      rail.current?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
  }, [location.key, showingResults]);

  useEffect(() => {
    if (!open) return;
    const list = rail.current;
    const opener = document.activeElement;
    const selected =
      list?.querySelector<HTMLElement>(".is-active") ?? list?.querySelector<HTMLElement>("a[href]");
    (focusSearch.current ? input.current : selected)?.focus();
    focusSearch.current = false;
    return () => {
      if (
        opener instanceof HTMLElement &&
        opener.isConnected &&
        (list?.contains(document.activeElement) || document.activeElement === document.body)
      )
        opener.focus();
    };
  }, [open]);

  // The shared dialog initially focuses itself. Keep the shortcut local to that
  // dialog, including its initial focus and excluding any dialog opened over it.
  useEffect(() => {
    const dialog = rail.current?.closest<HTMLElement>('[role="dialog"]');
    if (!dialog) return;
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (
        event.key !== "/" ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing ||
        !(target instanceof HTMLElement) ||
        target.closest('[role="dialog"]') !== dialog ||
        target.closest('input,textarea,select,[contenteditable], [role="menu"]')
      )
        return;
      event.preventDefault();
      if (mobile && !open) {
        focusSearch.current = true;
        onOpen();
      } else input.current?.focus();
    }
    dialog.addEventListener("keydown", onKey);
    return () => dialog.removeEventListener("keydown", onKey);
  }, [mobile, open, onOpen]);

  function onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && (query || open)) {
      event.preventDefault();
      event.stopPropagation();
      if (query) {
        setQuery("");
        input.current?.focus();
      } else onDismiss();
    }
    if (event.target !== input.current) return;
    const first = rail.current?.querySelector<HTMLAnchorElement>("nav a");
    if (event.key === "Enter" && search) {
      event.preventDefault();
      first?.click();
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      first?.focus();
    }
  }
  const detail = settingsPlaceDetail({
    facts: view.facts,
    kind: view.kind,
    publicOrigin: snapshot.identityConfig?.publicOrigin,
  });
  const identity = (
    <>
      <Icon name={view.facts.remote ? "cloud" : "desktop"} />
      <span className="settings-navigation__identity">
        <span className="settings-navigation__connection-name">{view.name}</span>
        <span className="settings-navigation__connection-detail">{detail}</span>
      </span>
    </>
  );
  return (
    <>
      <aside
        aria-label="Settings"
        className={`settings-navigation${open ? " settings-navigation--open" : ""}`}
        id="settings-navigation"
        inert={mobile && !open}
        onKeyDown={onKeyDown}
        ref={rail}
      >
        <p className="settings-navigation__title">Settings</p>
        <div className="settings-navigation__search">
          <Icon name="search" />
          <input
            ref={input}
            type="search"
            aria-label="Search settings"
            placeholder="Search settings"
            aria-keyshortcuts="/"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                input.current?.focus();
              }}
            >
              <Icon name="close" />
            </button>
          ) : (
            <kbd aria-hidden="true">/</kbd>
          )}
        </div>
        <nav className="settings-navigation__links" aria-label="Settings sections">
          {showingResults ? (
            <SearchResults query={search} />
          ) : (
            <>
              {settingsGroups.map(({ label, sections }) => (
                <div className="settings-navigation__group" key={sections[0]}>
                  {label ? <h2>{label}</h2> : null}
                  {sections.map((section) => (
                    <SectionLink key={section} section={section} />
                  ))}
                </div>
              ))}
              <div className="settings-navigation__setup">
                <SectionLink section="setup" />
              </div>
            </>
          )}
        </nav>
        <div className="settings-navigation__account">
          {places ? (
            <button
              type="button"
              className="settings-navigation__connection"
              aria-haspopup="dialog"
              aria-label={`Switch Opensteer, ${view.name}, ${detail}`}
              title={view.name}
              onClick={() => setSwitching(true)}
            >
              {identity}
              <Icon name="chevron-down" />
            </button>
          ) : (
            <div className="settings-navigation__connection" title={view.name}>
              {identity}
            </div>
          )}
        </div>
      </aside>
      {switching && places ? (
        <Dialog
          labelledBy="switch-opensteer"
          title="Switch Opensteer"
          onClose={() => setSwitching(false)}
        >
          <PlaceMenuPlaces places={places} onClose={() => setSwitching(false)} />
        </Dialog>
      ) : null}
    </>
  );
}
