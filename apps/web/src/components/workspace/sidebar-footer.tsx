import { useEffect, useId, useState } from "react";
import { useNavigate } from "react-router";
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import type {
  DeploymentAccessSnapshot,
  DesktopDeploymentSummary,
  OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { shellPerson, type ShellPerson } from "../../account/shell-person.js";
import { useDesktopPlaces } from "../../desktop/places-context.js";
import {
  accountPortalAccountUrl,
  accountPortalHref,
  websiteSignInOrigin,
} from "../../portal/account-portal.js";
import { accountRoute } from "../account/account-route.js";
import { PersonAvatar } from "../account/person-avatar.js";
import { useOptionalShell } from "../app-shell.js";
import { DesktopUpdateButton } from "../desktop-update-button.js";
import { useAgentsRunOn } from "../devices/agents-run-on.js";
import { devicesRoute } from "../devices/device-routes.js";
import { toneDots } from "../devices/device-row-contents.js";
import { Icon, type IconName } from "../icon.js";
import { useSignOutRequest } from "../places/place-account.js";
import { Popover } from "../popover.js";
import { useToast } from "../toast.js";
import { runAction, toastOutcome } from "../use-action.js";

/**
 * The foot of the sidebar: where the agents run, then who is signed in. A signed-in person's
 * button opens their account menu, which holds Settings and signing out; with nobody signed in
 * the person's place signs in and Settings keeps a button of its own. A connection problem is
 * the pill's over the main column, never this row's.
 */
export function SidebarFooter({
  deploymentAccess,
  desktopDeployment,
  hostClient,
  onCloseMobile,
}: {
  readonly deploymentAccess: DeploymentAccessSnapshot | null;
  readonly desktopDeployment: DesktopDeploymentSummary | null;
  readonly hostClient: HostClient;
  readonly onCloseMobile: () => void;
}) {
  const navigate = useNavigate();
  const toast = useToast();
  // The Desktop shell provides its places to every screen; a browser has neither.
  const places = useDesktopPlaces();
  const shell = useOptionalShell();
  const desktopBridge = places?.bridge ?? shell?.desktopBridge ?? null;
  const user = useHostSelector(hostClient, selectUser);
  const ownerProfile = useHostSelector(hostClient, selectOwnerProfile);
  const identityConfig = useHostSelector(hostClient, selectIdentityConfig);
  const sessionSurface = useHostSelector(hostClient, selectSessionSurface);
  const account = (places?.snapshot ?? deploymentAccess)?.account ?? null;
  const person = shellPerson({
    user,
    ownerProfile,
    account,
    desktop: desktopBridge !== null,
    sessionSurface,
  });
  // In a browser, the Account's own page on the Opensteer website.
  const portal = accountPortalHref({ desktop: desktopBridge !== null, identityConfig });
  // An Account sign-in that ended on its own is worth a mark, not a banner: the Opensteer in use
  // is unaffected, and the row beside it says what to do.
  const signInEnded = person === null && account?.status === "error";
  const signIn = person === null ? footerSignIn({ account, desktopBridge, identityConfig }) : null;
  const open = (path: string) => {
    onCloseMobile();
    void navigate(path);
  };
  const brand = (
    <span aria-hidden className="sidebar__me-mark">
      <span className="sidebar__me-brand">
        <img alt="" decoding="async" src="/opensteer.png" />
      </span>
      {signInEnded ? <span className="sidebar__me-alert" /> : null}
    </span>
  );
  return (
    <div className="sidebar__footer">
      <AgentsRunOn
        desktopDeployment={desktopDeployment}
        hostClient={hostClient}
        onOpen={() => open(devicesRoute)}
      />
      <div className="sidebar__me-row">
        {person ? (
          <AccountMenu
            accountHref={portal ? accountPortalAccountUrl(portal) : null}
            onOpen={open}
            onCloseMobile={onCloseMobile}
            person={person}
          />
        ) : signIn ? (
          <button
            className="sidebar__me"
            onClick={() => {
              onCloseMobile();
              if (signIn.kind === "portal") {
                window.location.assign(signIn.href);
                return;
              }
              void runAction(null, {
                label: "sign in",
                done: "signed in",
                happened: "you were signed in",
                execute: () => signIn.bridge.signIn(),
              }).then(toastOutcome(toast));
            }}
            type="button"
          >
            {brand}
            <span className="sidebar__me-name">{signInEnded ? "Sign in again" : "Sign in"}</span>
          </button>
        ) : (
          <button
            aria-haspopup="dialog"
            aria-label="Opensteer, account"
            className="sidebar__me"
            onClick={() => open(accountRoute)}
            type="button"
          >
            {brand}
            <span className="sidebar__me-name">Opensteer</span>
          </button>
        )}
        <DesktopUpdateButton />
        {person ? null : (
          <button
            aria-haspopup="dialog"
            aria-label="Settings"
            className="icon-btn sidebar__settings"
            onClick={() => open("/settings/general")}
            title="Settings · ⌘,"
            type="button"
          >
            <Icon name="settings" />
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The signed-in person's button and the menu it opens: who this is, Settings, in a browser the
 * Account's page on the website, and signing out. The menu is the shared Popover, so keys, focus
 * and dismissal are every menu's; it fades out before it goes, which a Popover alone never does.
 */
function AccountMenu({
  accountHref,
  onCloseMobile,
  onOpen,
  person,
}: {
  /** The Account's page on the Opensteer website, opened in a new tab; null in the desktop app. */
  readonly accountHref: string | null;
  readonly onCloseMobile: () => void;
  readonly onOpen: (path: string) => void;
  readonly person: ShellPerson;
}) {
  const requestSignOut = useSignOutRequest();
  const menuId = useId();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  // Each opening is a panel of its own, so one opened while the last still fades starts afresh.
  const [menu, setMenu] = useState<{ readonly key: number; readonly leaving: boolean } | null>(
    null,
  );
  const shown = person.email ?? person.name;
  const expanded = menu !== null && !menu.leaving;
  const openMenu = () => setMenu({ key: (menu?.key ?? 0) + 1, leaving: false });
  const close = () =>
    setMenu((current) => (current && !current.leaving ? { ...current, leaving: true } : current));
  const choose = (action: () => void) => {
    // Back on the button first: the dialog an item opens returns focus to whatever had it.
    anchor?.focus();
    close();
    action();
  };

  // A leaving panel takes no more presses or focus, and goes once its fade has played; with
  // reduced motion the fade is instant, so it goes at once.
  useEffect(() => {
    if (!menu?.leaving || !anchor) return;
    const panel = anchor.ownerDocument.getElementById(menuId);
    if (panel?.contains(anchor.ownerDocument.activeElement)) anchor.focus();
    let current = true;
    void Promise.allSettled(
      panel?.getAnimations?.().map((animation) => animation.finished) ?? [],
    ).then(() => {
      if (current) setMenu(null);
    });
    return () => {
      current = false;
    };
  }, [anchor, menu, menuId]);

  return (
    <>
      <button
        aria-controls={expanded ? menuId : undefined}
        aria-expanded={expanded}
        aria-haspopup="menu"
        className="sidebar__me"
        onClick={() => (expanded ? close() : openMenu())}
        onKeyDown={(event) => {
          // As a menu button does: the arrows open it, focus on its first item.
          if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !expanded) {
            event.preventDefault();
            openMenu();
          }
        }}
        ref={setAnchor}
        title={shown}
        type="button"
      >
        <span aria-hidden className="sidebar__me-mark">
          <PersonAvatar person={person} size="medium" />
        </span>
        <span className="sidebar__me-name">{shown}</span>
        <Icon className="sidebar__me-chevron" name="chevron-down" />
      </button>
      {menu && anchor ? (
        <Popover
          anchor={anchor}
          className={menu.leaving ? "sidebar__me-menu is-leaving" : "sidebar__me-menu"}
          id={menuId}
          key={menu.key}
          label={`Signed in as ${shown}`}
          matchAnchorWidth
          onClose={close}
        >
          {/* The menu's own name says it; this is for the eye. */}
          <p aria-hidden className="sidebar__me-signed-in">
            Signed in as {shown}
          </p>
          <div className="picker__section" role="none">
            <AccountMenuItem
              icon="settings"
              label="Settings"
              onSelect={() => choose(() => onOpen("/settings/general"))}
            />
            {accountHref ? (
              <AccountMenuItem
                external
                icon="user"
                label="Account"
                onSelect={() =>
                  choose(() => window.open(accountHref, "_blank", "noopener,noreferrer"))
                }
              />
            ) : null}
          </div>
          <div className="picker__section" role="none">
            {requestSignOut ? (
              <AccountMenuItem
                icon="log-out"
                label="Sign out…"
                onSelect={() =>
                  choose(() => {
                    onCloseMobile();
                    requestSignOut();
                  })
                }
              />
            ) : null}
          </div>
        </Popover>
      ) : null}
    </>
  );
}

function AccountMenuItem({
  external = false,
  icon,
  label,
  onSelect,
}: {
  /** It opens a page of the website in a new tab, and says so. */
  readonly external?: boolean;
  readonly icon: IconName;
  readonly label: string;
  readonly onSelect: () => void;
}) {
  return (
    <button
      aria-label={external ? `${label} (opens in a new tab)` : undefined}
      className="picker__row"
      onClick={onSelect}
      role="menuitem"
      type="button"
    >
      <span className="picker__check picker__check--icon">
        <Icon name={icon} />
      </span>
      <span className="picker__label">{label}</span>
      {external ? <Icon className="sidebar__me-external" name="external-link" /> : null}
    </button>
  );
}

/**
 * Where the agents run, from the same view as the Settings footer, so both say the same words:
 * the line, its dot, and how that computer is now (said to a screen reader and on hover). It
 * opens Settings › Devices.
 */
function AgentsRunOn({
  desktopDeployment,
  hostClient,
  onOpen,
}: {
  readonly desktopDeployment: DesktopDeploymentSummary | null;
  readonly hostClient: HostClient;
  readonly onOpen: () => void;
}) {
  const machines = useHostSelector(hostClient, selectMachines);
  const identityConfig = useHostSelector(hostClient, selectIdentityConfig);
  const deploymentId = useHostSelector(hostClient, selectDeploymentId);
  const where = useAgentsRunOn({ deploymentId, identityConfig, machines }, desktopDeployment);
  if (!where) return null;
  return (
    <button
      className="sidebar__where"
      onClick={onOpen}
      title={`${where.line} · ${where.status}`}
      type="button"
    >
      <span aria-hidden className={`status-dot status-dot--${toneDots[where.tone]}`} />
      <span className="sidebar__where-name">{where.line}</span>
      <span className="visually-hidden sidebar__where-status">, {where.status}</span>
    </button>
  );
}

const selectUser = (snapshot: HostSnapshot) => snapshot.user;
const selectOwnerProfile = (snapshot: HostSnapshot) => snapshot.ownerProfile;
const selectIdentityConfig = (snapshot: HostSnapshot) => snapshot.identityConfig;
const selectSessionSurface = (snapshot: HostSnapshot) => snapshot.sessionSurface;
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectDeploymentId = (snapshot: HostSnapshot) => snapshot.deploymentId;

/**
 * How the footer signs in when nobody is: the desktop app's own Account sign-in, or in a browser
 * the Account portal the Home advertises. Null while a sign-in is already under way or none is
 * offered; the row then opens Settings › Account.
 */
function footerSignIn(input: {
  readonly account: DeploymentAccessSnapshot["account"] | null;
  readonly desktopBridge: OpensteerDesktopBridge | null;
  readonly identityConfig: HostSnapshot["identityConfig"];
}):
  | { readonly kind: "desktop"; readonly bridge: OpensteerDesktopBridge }
  | { readonly kind: "portal"; readonly href: string }
  | null {
  if (input.desktopBridge) {
    const status = input.account?.status;
    return input.account?.available && (status === "signed-out" || status === "error")
      ? { kind: "desktop", bridge: input.desktopBridge }
      : null;
  }
  // Only a page the website opened signs in through it; any other signs in at this Opensteer.
  const href = websiteSignInOrigin(input.identityConfig);
  return href ? { kind: "portal", href } : null;
}
