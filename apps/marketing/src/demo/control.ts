import { find, icon } from "../dom.js";
import { APPLE_MARK, tile, type IconName } from "./icons.js";

/**
 * Two small working pictures of control. The first is an agent asking for access: the person
 * picks what it may use and allows or denies it. The second is a running task asking before a
 * step: the person allows it once, declines it, or stops the agent.
 */

const claudeTile = (): string => tile("claude", 34, "ctl__mark");

/** Each scope wears the icon of what it opens: a browser, the desktop apps, the phone, approval. */
const SCOPE_ICON: Record<string, string> = {
  "Work browser": tile("chrome", 28),
  "Desktop apps": `<span class="ctl__stack" aria-hidden="true">${tile("excel", 15)}${tile("powerpoint", 15)}${tile("sap", 15)}</span>`,
  "iPhone screen": tile("iphone", 28),
  "Ask before acting": tile("shield", 28),
};

const SCOPES: readonly (readonly [label: string, on: boolean])[] = [
  ["Work browser", true],
  ["Desktop apps", false],
  ["iPhone screen", false],
  ["Ask before acting", true],
];

const toggle = ([label, on]: (typeof SCOPES)[number]): string =>
  `<li class="ctl__row"><span class="ctl__label">${SCOPE_ICON[label] ?? ""}<span>${label}</span></span><button class="ctl__switch" type="button" role="switch" aria-checked="${on}" aria-label="${label}"></button></li>`;

export function mountAccess(root: HTMLElement): void {
  root.innerHTML = `<div class="ctl__head">${claudeTile()}<div><b>Claude wants access</b><small>claude.ai</small></div></div>
<ul class="ctl__rows" data-part="ask">${SCOPES.map(toggle).join("")}</ul>
<div class="ctl__done" data-part="done" hidden role="status">${icon("i-check")}<b></b><small></small></div>
<div class="ctl__foot" data-part="actions"><button class="btn btn--sm" type="button" data-act="deny">Deny</button><button class="btn btn--sm btn--accent" type="button" data-act="allow">Allow</button></div>
<div class="ctl__foot" data-part="reset" hidden><button class="btn btn--sm" type="button" data-act="reset">Reset</button></div>`;

  const ask = find(root, '[data-part="ask"]');
  const done = find(root, '[data-part="done"]');
  const actions = find(root, '[data-part="actions"]');
  const reset = find(root, '[data-part="reset"]');

  root.addEventListener("click", (event) => {
    const target = event.target as Element;
    const sw = target.closest<HTMLButtonElement>(".ctl__switch");
    if (sw) {
      sw.setAttribute("aria-checked", String(sw.getAttribute("aria-checked") !== "true"));
      return;
    }
    const act = target.closest<HTMLElement>("[data-act]")?.dataset["act"];
    if (!act) return;
    const finished = act !== "reset";
    ask.hidden = finished;
    actions.hidden = finished;
    done.hidden = !finished;
    reset.hidden = !finished;
    if (!finished) return;
    const picked = [...root.querySelectorAll<HTMLElement>(".ctl__row")]
      .filter((row) => row.querySelector('[aria-checked="true"]'))
      .map((row) => row.querySelector(".ctl__label > span:last-child")?.textContent ?? "");
    done.dataset["tone"] = act;
    find(done, "b").textContent = act === "allow" ? "Allowed" : "Denied";
    find(done, "small").textContent =
      act === "deny"
        ? "Claude gets nothing."
        : picked.length
          ? picked.join(" · ")
          : "Nothing selected.";
  });
}

/** A finished step: the app it happened in, what was done, and a green check. */
const step = (app: IconName, text: string, mark = "i-check", cls = ""): string =>
  `<li${cls ? ` class="${cls}"` : ""}>${tile(app, 18)}<span>${text}</span>${icon(mark)}</li>`;

type Step = "asking" | "allowed" | "declined" | "stopped";

export function mountApprove(root: HTMLElement): void {
  root.innerHTML = `<div class="ctl__head">${claudeTile()}<div><b>Book the Lisbon flight</b><small class="ctl__live" data-part="state"></small></div><span class="ctl__on"><span class="ctl__apple" aria-hidden="true">${APPLE_MARK}</span>iPhone</span></div>
<ul class="ctl__log" data-part="log">${step("chrome", "Opened united.com")}${step("united", "Picked the 9:40 flight")}</ul>
<div class="ctl__ask" data-part="ask"><div class="ctl__askq">${tile("united", 30)}<p>Claude wants to run a script on united.com</p></div><div class="ctl__btns"><button class="btn btn--sm" type="button" data-act="deny">Don't allow</button><button class="btn btn--sm btn--accent" type="button" data-act="allow">Allow once</button></div></div>
<div class="ctl__foot ctl__foot--split"><button class="ctl__stop" type="button" data-act="stop">${icon("i-stop")}Stop Claude</button><button class="btn btn--sm" type="button" data-act="reset" hidden>Reset</button></div>`;

  const state = find(root, '[data-part="state"]');
  const log = find(root, '[data-part="log"]');
  const ask = find(root, '[data-part="ask"]');
  const stop = find<HTMLButtonElement>(root, '[data-act="stop"]');
  const reset = find<HTMLButtonElement>(root, '[data-act="reset"]');
  const base = log.innerHTML;

  const added: Record<Step, () => string> = {
    asking: () => "",
    allowed: () => step("united", "Ran a script on united.com", "i-check", "is-new"),
    declined: () => step("shield", "You said no. Claude skipped it.", "i-xmark", "is-new is-off"),
    stopped: () => step("claude", "You stopped Claude.", "i-stop", "is-new is-stop"),
  };

  const show = (at: Step): void => {
    root.dataset["step"] = at;
    state.textContent = {
      asking: "Claude needs you",
      allowed: "Claude is working",
      declined: "Claude is waiting",
      stopped: "Stopped",
    }[at];
    ask.hidden = at !== "asking";
    stop.disabled = at === "stopped";
    reset.hidden = at === "asking";
    log.innerHTML = base + added[at]();
  };

  root.addEventListener("click", (event) => {
    const act = (event.target as Element).closest<HTMLElement>("[data-act]")?.dataset["act"];
    if (act === "allow") show("allowed");
    else if (act === "deny") show("declined");
    else if (act === "stop") show("stopped");
    else if (act === "reset") show("asking");
  });
  show("asking");

  if ("IntersectionObserver" in window) {
    new IntersectionObserver(
      (entries) => {
        root.classList.toggle("is-visible", entries[0]?.isIntersecting === true);
      },
      { threshold: 0.05 },
    ).observe(root);
  } else {
    root.classList.add("is-visible");
  }
}
