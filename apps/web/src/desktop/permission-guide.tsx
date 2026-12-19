import {
  devicePermissionFeature,
  devicePermissionLabel,
  macPermissionPage,
  type MacPermission,
} from "@opensteer/core";
import type {
  DesktopPermissionGuide,
  DesktopPermissionGuideStep,
  OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../components/icon.js";

export type PermissionGuideBridge = Pick<
  OpensteerDesktopBridge,
  | "onPermissionGuideChanged"
  | "permissionGuide"
  | "permissionGuideClose"
  | "permissionGuideFit"
  | "permissionGuideStartDrag"
>;

/** On macOS 27.3 one permission takes several things from the person, in order; before it, one. */
function stepsOf(permission: MacPermission): readonly DesktopPermissionGuideStep[] {
  return isFullDiskAccess(permission)
    ? ["open", "choose", "allow", "confirm"]
    : ["add", "allow", "confirm"];
}

/** macOS keeps Messages behind Full Disk Access, which the app reading it is given by itself. */
function isFullDiskAccess(permission: MacPermission): boolean {
  return permission === "full-disk-access" || permission === "messages";
}

interface Shown extends DesktopPermissionGuide {
  /** The card keeps the room 27.3's multi-step flows take until the next permission. */
  readonly stepped: boolean;
}

/** What to draw, as main says it. */
function useGuide(bridge: PermissionGuideBridge): Shown | null {
  const [shown, setShown] = useState<Shown | null>(null);
  useEffect(() => {
    let told = false;
    const show = (guide: DesktopPermissionGuide | null) =>
      // Nothing to show means the window is going: what it last drew stays until it has.
      setShown((before) =>
        guide
          ? {
              ...guide,
              stepped:
                stepsOf(guide.permission).includes(guide.step) ||
                (guide.asksHowMuch === true &&
                  (isFullDiskAccess(guide.permission) || guide.permission === "accessibility")) ||
                (guide.permissions.some(
                  ({ on, permission }) => on && permission === guide.permission,
                ) &&
                  before?.permission === guide.permission &&
                  before.stepped),
            }
          : before,
      );
    const stop = bridge.onPermissionGuideChanged?.((guide) => {
      told = true;
      show(guide);
    });
    void bridge.permissionGuide?.().then(
      (guide) => {
        if (!told) show(guide);
      },
      () => undefined,
    );
    return () => {
      told = true;
      stop?.();
    };
  }, [bridge]);
  return shown;
}

/**
 * The one window beside System Settings while the person turns a permission on: what to do now,
 * with a picture of what to use. The card is the window's own titlebar, so it moves by any part
 * of it but its icon, which is what macOS's list takes.
 */
export function PermissionGuidePage({ bridge }: { readonly bridge: PermissionGuideBridge }) {
  const guide = useGuide(bridge);
  const card = useRef<HTMLDivElement>(null);
  usePanelDocument();

  // The window is as tall as the card and its shadow, so nothing unseen keeps clicks.
  useLayoutEffect(() => {
    const element = card.current;
    if (!element) return;
    const fit = () => {
      const { marginBottom, marginTop } = getComputedStyle(element);
      const raw = Math.ceil(
        element.offsetHeight + parseFloat(marginTop || "0") + parseFloat(marginBottom || "0"),
      );
      const height = Math.max(40, Math.min(900, raw));
      void bridge.permissionGuideFit?.({ height })?.catch(() => undefined);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [bridge, guide === null]);

  const at = guide
    ? guide.permissions.findIndex((listed) => listed.permission === guide.permission)
    : -1;
  const left = guide ? guide.permissions.filter(({ on }, index) => !on && index >= at).length : 0;
  const closable = guide !== null && !(guide.step === "done" && left === 0);

  useEffect(() => {
    if (!closable) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") void bridge.permissionGuideClose?.()?.catch(() => undefined);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [bridge, closable]);

  if (!guide) return null;
  const { app, permission, permissions, step } = guide;
  // One refused in macOS's own question is passed by, so only what comes after this is still to go.
  const { detail, picture, title } = instruction(guide, left);
  const steps = stepsOf(permission);
  const place = steps.indexOf(step) + 1;
  const listed = permissions.length > 1 || guide.stepped;
  return (
    <div
      className={`permission-guide${guide.stepped ? " permission-guide--stepped" : listed ? " permission-guide--listed" : ""}`}
      ref={card}
    >
      {closable ? (
        <button
          aria-label="Close"
          className="permission-guide__close"
          onClick={() => void bridge.permissionGuideClose?.()?.catch(() => undefined)}
          type="button"
        >
          <Icon name="close" />
        </button>
      ) : null}
      {/* It stays while the step in it is drawn anew, or a screen reader would not say the next. */}
      <div role="status">
        <div className="permission-guide__step" key={`${permission}:${step}`}>
          <div className="permission-guide__picture">
            {step === "drag" || step === "choose" ? (
              <span
                aria-label={app.name}
                className="permission-guide__app"
                draggable
                onDragStart={(event) => {
                  // macOS carries the app itself, which only main can hand it.
                  event.preventDefault();
                  void bridge.permissionGuideStartDrag?.()?.catch(() => undefined);
                }}
                role="img"
              >
                <AppIcon guide={guide} />
              </span>
            ) : (
              picture
            )}
          </div>
          <div className="permission-guide__words">
            <h1>{title}</h1>
            {detail ? <p>{detail}</p> : null}
          </div>
        </div>
      </div>
      {listed ? (
        <ul className="permission-guide__list">
          {permissions.map(({ on, permission: key }) => (
            <li className={on || key === permission ? undefined : "is-later"} key={key}>
              {rowName(key)}
              {on ? (
                <span className="permission-guide__on">
                  <Icon name="check" />
                  On
                </span>
              ) : key === permission && place ? (
                <span className="permission-guide__place">
                  {place} of {steps.length}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Where the icon goes, shown as the move itself, in a window of its own that lets every click
 * through. Main stretches it from the guide's icon to System Settings' list, and `#left-down` says
 * which corner of it the move starts from.
 */
export function PermissionGuideDragPage({ bridge }: { readonly bridge: PermissionGuideBridge }) {
  const guide = useGuide(bridge);
  const [way, setWay] = useState(window.location.hash);
  usePanelDocument();
  useEffect(() => {
    const read = () => setWay(window.location.hash);
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  if (!guide) return null;
  return (
    <div
      aria-hidden
      className={`permission-guide-drag${way.includes("left") ? " is-left" : ""}${way.includes("up") ? " is-up" : ""}`}
    >
      <AppIcon guide={guide} />
      <svg
        className="permission-guide-drag__hand"
        stroke="#111"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.3"
        viewBox="0 0 24 24"
      >
        <path
          d="M2 14a2 2 0 0 1 4 0V9a2 2 0 0 1 4 0V8a2 2 0 0 1 4 0v1a2 2 0 0 1 4 0v2a2 2 0 0 1 4 0v3a8 8 0 0 1-8 8h-4a8 8 0 0 1-8-8Z"
          fill="#fff"
        />
        <path d="M6 14V9M10 11V8.5M14 11V9M18 12v-1" fill="none" />
      </svg>
    </div>
  );
}

/** Only this page's document is clear: the window is the card and nothing else. */
function usePanelDocument(): void {
  useLayoutEffect(() => {
    document.documentElement.dataset.panel = "permission-guide";
    return () => {
      delete document.documentElement.dataset.panel;
    };
  }, []);
}

function AppIcon({ guide }: { readonly guide: DesktopPermissionGuide }) {
  return (
    <img
      alt=""
      className="permission-guide__icon"
      draggable={false}
      src={
        guide.app.iconPng
          ? `data:image/png;base64,${guide.app.iconPng}`
          : guide.permission === "screen-recording" || guide.permission === "accessibility"
            ? "/computer-use.png"
            : "/opensteer.png"
      }
    />
  );
}

interface Instruction {
  readonly detail?: string;
  readonly picture?: ReactNode;
  readonly title: string;
}

/** The one thing to do now, and the thing to do it with. */
function instruction(
  { app, asksHowMuch, permission, step, stepped }: Shown,
  left: number,
): Instruction {
  // 27.3's two pages that ask how much to allow word their buttons apart.
  const bypass = isFullDiskAccess(permission);
  const modernReopen = asksHowMuch === true || stepped;
  switch (step) {
    case "drag":
      return { title: "Drag this icon into the list" };
    case "switch":
      return { picture: pictures.switch, title: `Turn on ${app.name}` };
    case "open":
      return {
        detail: "Then click + under the list.",
        picture: pictures.open,
        title: `Click ${macPermissionPage(permission, true)}`,
      };
    case "add":
      return {
        detail: `Then choose ${app.name}.`,
        picture: pictures.add,
        title: "Click + under the list",
      };
    case "choose":
      return { detail: "Then click Add.", title: "Drag this icon into the window" };
    case "allow":
      return {
        detail: "A red warning comes next. Apple shows it for any app that needs this.",
        picture: pictures.allow,
        title: `Click ${bypass ? "Bypass" : "Override"} System Protections`,
      };
    case "confirm":
      return {
        detail: `Scroll down for the rest, then click ${bypass ? "Turn On Full Disk Access" : "Allow System & App Protection Override"}.`,
        picture: pictures.confirm,
        title: "Click every red OK",
      };
    case "done":
      return {
        picture: (
          <span className="permission-guide__done">
            <Icon name="check" />
          </span>
        ),
        title:
          left === 0
            ? `${devicePermissionFeature(permission)} is on`
            : left === 1
              ? "One more to go"
              : `${left} more to go`,
      };
    case "reopen":
      // Whatever macOS says, Full Disk Access reaches an app at once; quitting Opensteer would end
      // what its agents are doing.
      return permission === "full-disk-access"
        ? {
            detail: "Opensteer can already use it.",
            picture: modernReopen ? asks.quitLater : asks.later,
            title: modernReopen ? "Click Quit Later" : "Click Later",
          }
        : bypass && modernReopen
          ? { picture: asks.quitNow, title: "Click Quit Now" }
          : { picture: asks.reopen, title: "Click Quit & Reopen" };
  }
}

function rowName(permission: MacPermission): string {
  return permission === "full-disk-access"
    ? "Files and commands"
    : devicePermissionLabel(permission);
}

/* The picture is always the part of System Settings to use next, in the app's own accent. */
function Picture({ children }: { readonly children: ReactNode }) {
  return (
    <svg aria-hidden className="permission-guide__drawing" fill="none" viewBox="0 0 132 92">
      <rect className="edge" height="90" rx="11" width="130" x="1" y="1" />
      {children}
    </svg>
  );
}

const line = (x: number, y: number, width: number, height = 5) => (
  <rect className="line" height={height} rx={height / 2} width={width} x={x} y={y} />
);
const button = (x: number, width: number, use = false) => (
  <rect className={use ? "use" : "line"} height="17" rx="5" width={width} x={x} y="67" />
);

const pill = (x: number, y: number, width: number, use: boolean) => (
  <rect className={use ? "use" : "line"} height="17" rx="8.5" width={width} x={x} y={y} />
);

const pictures = {
  add: (
    <Picture>
      {line(14, 15, 64)}
      {line(14, 30, 88)}
      {line(14, 45, 52)}
      <path className="rule" d="M1 64h130" />
      <rect className="use" height="18" rx="5" width="22" x="7" y="68" />
      <path className="on-use" d="M18 72v10M13 77h10" />
      {line(40, 76, 9, 2)}
    </Picture>
  ),
  allow: (
    <Picture>
      {line(40, 16, 52)}
      {line(22, 31, 88)}
      {line(30, 42, 72)}
      {button(8, 52, true)}
      {button(70, 22)}
      {button(96, 28)}
    </Picture>
  ),
  confirm: (
    <Picture>
      {[0, 1, 2, 3, 4].map((row) => (
        <g key={row}>
          {line(12, 11.3 + row * 15.6, 62)}
          <rect className="red" height="10.6" rx="3.5" width="30" x="92" y={8.5 + row * 15.6} />
        </g>
      ))}
    </Picture>
  ),
  open: (
    <Picture>
      {line(14, 17, 58)}
      <path className="rule" d="M8 31h116" />
      <rect className="use" height="24" rx="6" width="116" x="8" y="35" />
      <rect className="ink" height="5" rx="2.5" width="62" x="16" y="44.5" />
      <path className="on-use" d="m112 43 4 4-4 4" />
      <path className="rule" d="M8 63h116" />
      {line(14, 74, 44)}
    </Picture>
  ),
  switch: (
    <Picture>
      {line(14, 17, 58)}
      <rect className="line" height="11" rx="5.5" width="20" x="104" y="14" />
      <path className="rule" d="M8 32h116" />
      {line(14, 43.5, 66)}
      <rect className="use" height="14" rx="7" width="25" x="99" y="39" />
      <circle className="ink" cx="117" cy="46" r="5" />
      <path className="rule" d="M8 60h116" />
      {line(14, 71, 44)}
      <rect className="line" height="11" rx="5.5" width="20" x="104" y="68" />
    </Picture>
  ),
} satisfies Partial<Record<DesktopPermissionGuideStep, ReactNode>>;

/** macOS's question about quitting the app, with its buttons one over the other or side by side. */
const stacked = (use: "upper" | "lower") => (
  <Picture>
    {line(30, 13, 72)}
    {line(22, 25, 88)}
    {pill(20, 42, 92, use === "upper")}
    {pill(20, 65, 92, use === "lower")}
  </Picture>
);
const paired = (use: "left" | "right") => (
  <Picture>
    {line(16, 16, 78)}
    {line(16, 29, 62)}
    {pill(15, 58, 47, use === "left")}
    {pill(70, 58, 47, use === "right")}
  </Picture>
);
const asks = {
  later: stacked("lower"),
  quitLater: paired("left"),
  quitNow: paired("right"),
  reopen: stacked("upper"),
};
