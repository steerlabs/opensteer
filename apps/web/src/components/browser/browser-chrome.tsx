import type { BrowserTabHistory, BrowserSecurityState, TabId } from "@opensteer/core";
import { useNavigate } from "react-router";
import { SurfaceMenu, type SurfaceMenuItem } from "../surface-menu.js";
import { useTabCloser } from "../workspace/tab-closer.js";
import { BrowserDownloads } from "./browser-downloads.js";
import { ProfileChip } from "../workspace/profile-chip.js";
import { taskLinkOrigin } from "../workspace/task-link-origin.js";
import { Popover } from "../popover.js";
import { browserAddressParts, offeredPreviewLink, taskForPreview } from "@opensteer/client/host";
import {
  sameIdentity,
  startPageIndex,
  startPageProfile,
  webSearchUrl,
  type BrowserIdentityChoice,
  type HostClient,
  type HostedBrowser,
  type PlaceItem,
  type HostSnapshot,
  type StartPageIndex,
} from "@opensteer/client/host";
import { useHostSelector, usePlaceList } from "@opensteer/client/react";
import { useOptionalWorkspace } from "../workspace/workspace-context.js";
import { OmniboxResults, useOmnibox } from "./omnibox.js";
export { normalizeNavigationInput } from "@opensteer/client/host";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { NativeProgressStore } from "./native-browser-presentation.js";
import {
  browserSiteForUrl,
  browserSiteLabel,
  browserTabTitle,
  type BrowserTabSummary,
} from "@opensteer/client/host";
import { Icon } from "../icon.js";
import { usePopUpToolbar } from "../pop-up.js";

/**
 * The page's one row, laid out as a browser's toolbar: the drawer's button
 * where there is one (`leading`), back, forward, reload (Stop while the page
 * loads), the address, and then who is in the page and its own actions
 * (`trailing`). On a phone the navigation buttons move into the page's menu,
 * and the row names the page — its title over its site — until a tap asks
 * for the address.
 */
export const BrowserToolbar = memo(function BrowserToolbar({
  activeTab,
  history,
  onHistory,
  progress,
  progressStore,
  security,
  failure,
  zoom,
  syncing,
  addressEnabled,
  localAddress = false,
  canGoBack,
  canGoForward,
  place,
  hosted,
  compact = false,
  disabled,
  focusAddress = false,
  find = null,
  notice = null,
  leading,
  loading = false,
  mark = null,
  omnibox,
  onBack,
  onForward,
  onNavigate,
  onNavigated,
  onReload,
  onStop,
  actions,
  options,
  trailing,
}: {
  activeTab: BrowserTabSummary | undefined;
  history?: BrowserTabHistory | undefined;
  onHistory?: (index: number, url: string) => void;
  progress?: number | null | undefined;
  progressStore?: NativeProgressStore | undefined;
  security?: BrowserSecurityState | undefined;
  failure?: unknown;
  zoom?: BrowserZoom | undefined;
  syncing?: boolean;
  addressEnabled?: boolean;
  localAddress?: boolean;
  canGoBack?: boolean | undefined;
  canGoForward?: boolean | undefined;
  place: PlaceItem | null;
  /** A cloud browser has a profile even before it has a tab. */
  hosted?: HostedBrowser["placement"];
  compact?: boolean;
  disabled: boolean;
  /** A blank page: the address takes the keyboard as it appears. */
  focusAddress?: boolean;
  find?: BrowserFindControls | null;
  notice?: ReactNode;
  leading?: ReactNode;
  /** The page is loading: Reload becomes Stop. */
  loading?: boolean;
  /** The site's icon at the start of the address. */
  mark?: ReactNode;
  omnibox: { readonly hostClient: HostClient; readonly choice: BrowserIdentityChoice };
  onBack: () => void;
  onForward: () => void;
  onNavigate: (url: string, typed?: boolean) => void;
  /** After Enter: where the keyboard goes, as a browser hands it to the page. */
  onNavigated?: () => void;
  onReload: () => void;
  onStop?: () => void;
  actions?: ReactNode;
  options?:
    | {
        items?: readonly SurfaceMenuItem[];
        buttonRef?: (button: HTMLButtonElement | null) => void;
        onOpen?: () => void;
      }
    | undefined;
  trailing?: ReactNode;
}) {
  const chip =
    place?.identity || hosted ? (
      <ProfileChip
        disabled={disabled}
        hostClient={omnibox.hostClient}
        place={place}
        hosted={hosted}
      />
    ) : null;
  const [editing, setEditing] = useState(false);
  const startEditing = useCallback(() => setEditing(true), []);
  const stopEditing = useCallback(() => setEditing(false), []);
  const toolbarRef = usePopUpToolbar();
  const url = activeTab?.url ?? "";
  // A page with no address yet has nothing to name: the address is the point.
  const named =
    compact && !editing && activeTab !== undefined && url !== "" && url !== "about:blank";
  return (
    <div
      ref={toolbarRef}
      className={
        compact
          ? "browser-toolbar browser-toolbar--compact surface-row"
          : "browser-toolbar surface-row"
      }
    >
      {leading}
      {compact ? null : (
        <div className="browser-controls">
          {(["back", "forward"] as const).map((direction) => (
            <HistoryButton
              key={direction + activeTab?.id}
              direction={direction}
              disabled={disabled || (direction === "back" ? canGoBack : canGoForward) === false}
              history={history}
              onHistory={onHistory}
              onStep={direction === "back" ? onBack : onForward}
            />
          ))}
          {/* One button that changes, as a browser's does, so focus stays on it. */}
          <button
            aria-label={loading && onStop ? "Stop loading" : "Reload page"}
            disabled={disabled}
            onClick={loading && onStop ? onStop : onReload}
            title={loading && onStop ? "Stop" : "Reload"}
            type="button"
          >
            <Icon name={loading && onStop ? "close" : "reload"} />
          </button>
        </div>
      )}
      {named ? (
        <>
          {chip}
          <BrowserPageName
            onEdit={disabled && !addressEnabled ? null : startEditing}
            tab={activeTab}
          />
          {loading ? <LoadingProgress progress={progress} progressStore={progressStore} /> : null}
        </>
      ) : (
        <BrowserAddress
          localAddress={localAddress}
          chip={chip}
          omnibox={omnibox}
          loading={loading}
          disabled={addressEnabled ? false : disabled}
          progress={progress}
          progressStore={progressStore}
          failure={failure}
          security={security}
          zoom={zoom}
          focusOnMount={editing || focusAddress}
          key={activeTab?.id ?? "no-active-tab"}
          mark={mark}
          onDone={compact ? stopEditing : null}
          onNavigate={onNavigate}
          onNavigated={onNavigated ?? null}
          tabId={activeTab?.id ?? null}
          url={url}
        />
      )}
      {syncing ? (
        <span className="browser-sync" role="status" title="Reconnecting to the Host">
          Reconnecting…
        </span>
      ) : null}
      {find ? <BrowserFind controls={find} /> : null}
      {notice ? (
        <div className="browser-notice" role="status">
          {notice}
        </div>
      ) : null}
      {actions}
      {place ? <BrowserDownloads /> : null}
      {options ? (
        <BrowserOptions
          place={place}
          buttonRef={options.buttonRef}
          onOpen={options.onOpen}
          items={[
            ...(compact
              ? [
                  {
                    disabled: disabled || canGoBack === false,
                    icon: "arrow-left" as const,
                    label: "Back",
                    onSelect: onBack,
                  },
                  {
                    disabled: disabled || canGoForward === false,
                    icon: "arrow-right" as const,
                    label: "Forward",
                    onSelect: onForward,
                  },
                  loading && onStop
                    ? { disabled, icon: "close" as const, label: "Stop", onSelect: onStop }
                    : { disabled, icon: "reload" as const, label: "Reload", onSelect: onReload },
                ]
              : []),
            ...(options.items ?? []),
          ]}
        />
      ) : null}
      {trailing}
    </div>
  );
});

function BrowserOptions({
  place,
  items,
  ...props
}: Omit<React.ComponentProps<typeof SurfaceMenu>, "label"> & { place: PlaceItem | null }) {
  const navigate = useNavigate();
  const closeTab = useTabCloser();
  return (
    <SurfaceMenu
      {...props}
      label="Browser options"
      items={[
        ...items,
        {
          icon: "shield",
          label: "Profiles and agent access…",
          onSelect: () => void navigate("/settings/sign-ins/browsers"),
        },
        {
          danger: true,
          disabled: !place,
          icon: "close",
          label: "Close tab",
          onSelect: () => {
            if (place) closeTab(place);
          },
        },
      ]}
    />
  );
}

/** A phone's row: the page's title over its site, the address a tap away. */
function BrowserPageName({ onEdit, tab }: { onEdit: (() => void) | null; tab: BrowserTabSummary }) {
  const title = browserTabTitle(tab);
  const site = browserSiteForUrl(tab.url);
  const siteLabel = site ? browserSiteLabel(site) : null;
  return (
    <button
      aria-label={`${[title, siteLabel].filter(Boolean).join(", ")}. Show the address`}
      className="browser-page-name"
      disabled={onEdit === null}
      onClick={onEdit ?? undefined}
      type="button"
    >
      <span className="browser-page-name__text">
        <span className="browser-page-name__title">{title}</span>
        {siteLabel && siteLabel !== title ? (
          <span className="browser-page-name__site">{siteLabel}</span>
        ) : null}
      </span>
    </button>
  );
}

/* ---- Address bar ---- */

const emptyOmniboxIndex: StartPageIndex = {
  apps: [],
  connected: false,
  groups: [],
  places: [],
  plugins: [],
  profiles: [],
};

function sameAddressSnapshot(left: HostSnapshot | null, right: HostSnapshot | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.connection === right.connection &&
    left.browserProfiles === right.browserProfiles &&
    left.browserPlacements === right.browserPlacements &&
    left.machines === right.machines &&
    left.tabs.layout === right.tabs.layout
  );
}

const BrowserAddress = memo(function BrowserAddress({
  localAddress,
  progress,
  progressStore,
  failure,
  security,
  zoom,
  chip,
  disabled,
  focusOnMount,
  loading,
  mark,
  omnibox,
  onDone,
  onNavigate,
  onNavigated,
  tabId,
  url,
}: {
  localAddress: boolean;
  progress: number | null | undefined;
  progressStore: NativeProgressStore | undefined;
  failure: unknown;
  security: BrowserSecurityState | undefined;
  zoom: BrowserZoom | undefined;
  chip: ReactNode;
  disabled: boolean;
  focusOnMount: boolean;
  loading: boolean;
  mark: ReactNode;
  omnibox: { readonly hostClient: HostClient; readonly choice: BrowserIdentityChoice };
  onDone: (() => void) | null;
  onNavigate: (url: string, typed?: boolean) => void;
  onNavigated: (() => void) | null;
  tabId: string | null;
  url: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const anchor = useRef<HTMLFormElement>(null);
  const workspace = useOptionalWorkspace();
  const [omniboxActive, setOmniboxActive] = useState(
    () => !disabled && (focusOnMount || url === "about:blank"),
  );
  const selectSnapshot = useCallback(
    (value: HostSnapshot): HostSnapshot | null => (omniboxActive ? value : null),
    [omniboxActive],
  );
  const snapshot = useHostSelector(omnibox.hostClient, selectSnapshot, sameAddressSnapshot);
  const effectiveSnapshot = omniboxActive ? (snapshot ?? omnibox.hostClient.getSnapshot()) : null;
  const places = usePlaceList(omnibox.hostClient, omniboxActive);
  const index = useMemo(() => {
    if (!effectiveSnapshot) return emptyOmniboxIndex;
    const base = startPageIndex({ snapshot: effectiveSnapshot, places });
    const withChoice = base.profiles.some((profile) =>
      sameIdentity(profile.identity, omnibox.choice),
    )
      ? base
      : {
          ...base,
          profiles: [
            ...base.profiles,
            { ...startPageProfile(base, omnibox.choice), available: true },
          ],
        };
    // Typing into a native page navigates that page even without a Host connection.
    return localAddress
      ? {
          ...withChoice,
          profiles: withChoice.profiles.map((profile) => ({ ...profile, available: true })),
        }
      : withChoice;
  }, [effectiveSnapshot, places, localAddress, omnibox.choice]);
  const pageValue = url === "about:blank" ? "" : url;
  const controller = useOmnibox({
    hostClient: omnibox.hostClient,
    index,
    choice: omnibox.choice,
    inputRef,
    pageValue,
    loading,
    failure,
    includeApps: false,
    onChoose: (row) => {
      const action = row.action;
      if (!row.available) return;
      if (action.kind === "switch-to-place")
        workspace?.nav.beginPlaceOperation({ byPerson: true })(action.destination);
      else if (action.kind === "open-url" || action.kind === "search-web") {
        const address = action.kind === "open-url" ? action.url : webSearchUrl(action.query);
        const snapshot = omnibox.hostClient.getSnapshot();
        const opened = tabId ? snapshot.tabs.get(tabId as TabId)?.openedBy : null;
        const task = taskForPreview(
          opened ?? undefined,
          tabId ? taskLinkOrigin(omnibox.hostClient, tabId) : null,
        );
        if (workspace && offeredPreviewLink(snapshot, task, address))
          workspace.openWebLink(address, task);
        else onNavigate(address, row.kind === "address");
        onNavigated?.();
      }
    },
    onFocusPage: () => onNavigated?.(),
  });
  useEffect(() => {
    if (!controller.focused && !controller.dirty && omniboxActive) setOmniboxActive(false);
  }, [controller.dirty, controller.focused, omniboxActive]);
  const parts = useMemo(
    () => (!controller.focused && !controller.dirty ? browserAddressParts(pageValue) : null),
    [controller.dirty, controller.focused, pageValue],
  );
  const lastFocusedTab = useRef<string | null>(null);
  useEffect(() => {
    if (disabled || !tabId || lastFocusedTab.current === tabId) return;
    lastFocusedTab.current = tabId;
    // One that came unasked takes no keyboard from whatever the person is doing, nor does any
    // behind an open dialog.
    if (workspace?.nav.cameUnasked(tabId) || document.querySelector('[aria-modal="true"]')) return;
    if (url === "about:blank" || focusOnMount) inputRef.current?.focus();
  }, [disabled, focusOnMount, tabId, url, workspace]);
  return (
    <form
      ref={anchor}
      className={["browser-address", chip ? "browser-address--chip" : ""].filter(Boolean).join(" ")}
      onSubmit={(event) => {
        event.preventDefault();
        controller.submit();
      }}
    >
      {chip}
      {security === "error" || security === "http" ? (
        <span
          className="browser-address__mark browser-address__warning"
          role="img"
          aria-label={security === "error" ? "Page unavailable" : "Not secure"}
        >
          <Icon name={security === "http" ? "unlock" : "alert-circle"} />
        </span>
      ) : mark ? (
        <span aria-hidden className="browser-address__mark">
          {mark}
        </span>
      ) : null}
      <span className="browser-address__field">
        <input
          {...controller.inputProps}
          data-untouched={controller.dirty ? undefined : ""}
          aria-label="Search or enter address"
          className={parts ? "is-dressed" : undefined}
          disabled={disabled}
          onBlur={(event) => {
            controller.inputProps.onBlur?.(event);
            if (controller.raw === pageValue && !controller.submitting) setOmniboxActive(false);
            onDone?.();
          }}
          onChange={(event) => {
            if (!omniboxActive) setOmniboxActive(true);
            controller.inputProps.onChange?.(event);
          }}
          onFocus={(event) => {
            setOmniboxActive(true);
            controller.inputProps.onFocus?.(event);
          }}
          onKeyDown={(event) => {
            if (!omniboxActive) setOmniboxActive(true);
            controller.inputProps.onKeyDown?.(event);
          }}
          onPointerDown={(event) => {
            if (event.button === 0) setOmniboxActive(true);
            controller.inputProps.onPointerDown?.(event);
          }}
          placeholder="Search or enter address"
          ref={inputRef}
        />
        {parts ? <BrowserAddressDisplay url={url} hidden /> : null}
      </span>
      {controller.dirty && !controller.submitting && controller.value !== pageValue ? (
        <button
          aria-label="Go"
          className="browser-address__go"
          onPointerDown={(event) => event.preventDefault()}
          type="submit"
        >
          <Icon name="arrow-right" />
        </button>
      ) : null}
      {zoom && Math.round(zoom.factor * 100) !== 100 ? (
        <button
          className="browser-zoom"
          type="button"
          title="Reset zoom"
          aria-label="Reset zoom"
          onClick={() => zoom.change(0)}
        >
          {Math.round(zoom.factor * 100)}%
        </button>
      ) : null}
      {loading ? <LoadingProgress progress={progress} progressStore={progressStore} /> : null}
      <OmniboxResults controller={controller} hostClient={omnibox.hostClient} anchor={anchor} />
    </form>
  );
});

export interface BrowserFindControls {
  readonly query: string;
  readonly activeMatch: number;
  readonly matches: number;
  readonly onQuery: (query: string) => void;
  readonly onStep: (forward: boolean) => void;
  readonly onClose: () => void;
}
function BrowserFind({ controls }: { readonly controls: BrowserFindControls }) {
  return (
    <form
      className={`browser-address browser-find${controls.query && controls.matches === 0 ? " has-no-match" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        controls.onStep(true);
      }}
    >
      <span aria-hidden className="browser-address__mark">
        <Icon name="search" />
      </span>
      <input
        aria-label="Find in page"
        autoFocus
        maxLength={1000}
        value={controls.query}
        onChange={(event) => controls.onQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            controls.onClose();
          }
          if (event.key === "Enter") {
            event.preventDefault();
            controls.onStep(!event.shiftKey);
          }
        }}
      />
      <span aria-live="polite" className="browser-find__count">
        {controls.query ? `${controls.activeMatch}/${controls.matches}` : ""}
      </span>
      <button
        aria-label="Previous match"
        disabled={!controls.query || !controls.matches}
        onClick={() => controls.onStep(false)}
        type="button"
      >
        <Icon name="arrow-up" />
      </button>
      <button
        aria-label="Next match"
        disabled={!controls.query || !controls.matches}
        onClick={() => controls.onStep(true)}
        type="button"
      >
        <span className="browser-find__down">
          <Icon name="arrow-up" />
        </span>
      </button>
      <button aria-label="Close find" onClick={controls.onClose} type="button">
        <Icon name="close" />
      </button>
    </form>
  );
}

export function BrowserAddressDisplay({
  url,
  hidden = false,
}: {
  readonly url: string;
  readonly hidden?: boolean;
}) {
  const parts = browserAddressParts(url);
  return (
    <span
      aria-hidden={hidden || undefined}
      aria-label={hidden ? undefined : url}
      className="browser-address__display"
    >
      <span className="browser-address__host">
        {parts?.host ?? (url === "about:blank" ? "New tab" : url)}
      </span>
      <span className="browser-address__rest">{parts?.rest ?? ""}</span>
    </span>
  );
}

interface BrowserZoom {
  factor: number;
  change: (direction: -1 | 0 | 1) => void;
}

const noProgressSubscribe = () => () => {};

const LoadingProgress = memo(function LoadingProgress({
  progress,
  progressStore,
}: {
  progress: number | null | undefined;
  progressStore?: NativeProgressStore | undefined;
}) {
  const subscribe = progressStore ? progressStore.subscribe : noProgressSubscribe;
  const read = useCallback(
    () => (progressStore ? progressStore.get() : (progress ?? null)),
    [progress, progressStore],
  );
  const value = useSyncExternalStore(subscribe, read, read);
  return (
    <span
      role="progressbar"
      aria-label="Page loading"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value == null ? undefined : Math.round(value * 100)}
      className="browser-loading"
    >
      <span style={value == null ? undefined : { transform: `scaleX(${value})` }} />
    </span>
  );
});

const HistoryButton = memo(function HistoryButton({
  direction,
  disabled,
  history,
  onHistory,
  onStep,
}: {
  direction: "back" | "forward";
  disabled: boolean;
  history: BrowserTabHistory | undefined;
  onHistory: ((index: number, url: string) => void) | undefined;
  onStep: () => void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const held = useRef(false);
  const [open, setOpen] = useState(false);
  const back = direction === "back";
  const entries = useMemo(() => {
    const filtered =
      history?.entries.filter(({ index }) =>
        back ? index < history.index : index > history.index,
      ) ?? [];
    if (back) filtered.reverse();
    return filtered;
  }, [back, history]);
  const available = !disabled && entries.length > 0 && !!onHistory;
  const cancel = () => clearTimeout(timer.current);
  useEffect(() => cancel, []);
  useEffect(() => setOpen(false), [history?.index, disabled]);
  const show = () => {
    cancel();
    if (available) setOpen(true);
  };
  return (
    <>
      <button
        ref={anchor}
        aria-label={back ? "Go back" : "Go forward"}
        disabled={disabled}
        aria-haspopup={available ? "menu" : undefined}
        aria-expanded={available ? open : undefined}
        title={back ? "Back" : "Forward"}
        type="button"
        onContextMenu={(event) => {
          event.preventDefault();
          show();
        }}
        onPointerDown={(event) => {
          held.current = false;
          if (event.button !== 0 || !available) return;
          cancel();
          timer.current = setTimeout(() => {
            held.current = true;
            show();
          }, 450);
        }}
        onPointerUp={cancel}
        onPointerCancel={cancel}
        onPointerLeave={cancel}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && available) {
            event.preventDefault();
            show();
          }
        }}
        onClick={() => {
          if (!held.current && !open) onStep();
          held.current = false;
        }}
      >
        <Icon name={back ? "arrow-left" : "arrow-right"} />
      </button>
      {open && available && anchor.current ? (
        <Popover
          anchor={anchor.current}
          below
          className="popover--surface browser-history"
          label={back ? "Back history" : "Forward history"}
          onClose={() => setOpen(false)}
        >
          <div className="picker__section">
            {entries.map((entry) => (
              <button
                key={entry.index}
                title={entry.url}
                type="button"
                role="menuitem"
                className="picker__row"
                onClick={() => {
                  setOpen(false);
                  onHistory(entry.index, entry.url);
                }}
              >
                <span className="picker__label">{entry.title || entry.url}</span>
              </button>
            ))}
          </div>
        </Popover>
      ) : null}
    </>
  );
});
