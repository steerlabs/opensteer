import "./ais.css";
import { MCP_MARK } from "./icons.js";
import { CURSOR_MARK, LOGOS, OPENCODE_MARK, geminiMark } from "./logos.js";

interface HarnessItem {
  readonly id: string;
  readonly short: string;
  readonly name: string;
  readonly plan: string;
  readonly tag: string;
  readonly mark: string;
}

const HARNESSES: readonly HarnessItem[] = [
  {
    id: "claude",
    short: "Claude",
    name: "Claude Code",
    plan: "Claude Pro, Max, or API",
    tag: "native",
    mark: LOGOS.claude,
  },
  {
    id: "chatgpt",
    short: "Codex",
    name: "Codex",
    plan: "ChatGPT Plus, Pro, or API",
    tag: "native",
    mark: LOGOS.chatgpt,
  },
  {
    id: "gemini",
    short: "Gemini",
    name: "Gemini & Antigravity",
    plan: "Google AI Pro or Ultra",
    tag: "native",
    mark: geminiMark("ais-gemini"),
  },
  {
    id: "grok",
    short: "Grok",
    name: "Grok",
    plan: "SuperGrok or xAI API",
    tag: "native",
    mark: LOGOS.grok,
  },
  {
    id: "cursor",
    short: "Cursor",
    name: "Cursor",
    plan: "Your Cursor agent & subscription",
    tag: "native",
    mark: CURSOR_MARK,
  },
  {
    id: "opencode",
    short: "OpenCode",
    name: "OpenCode & Pi",
    plan: "Local models · runs free on your Mac",
    tag: "local",
    mark: OPENCODE_MARK,
  },
  {
    id: "mcp",
    short: "Any MCP",
    name: "Any MCP agent",
    plan: "Plug any agent into one local endpoint",
    tag: "open MCP",
    mark: MCP_MARK,
  },
];

/**
 * Clean animated harness, model & subscription strip for `#models`.
 */
export function mountAis(root: HTMLElement): void {
  const first = HARNESSES[0];
  if (!first) return;
  root.innerHTML = `
    <div class="ais-strip">
      <div class="ais-dock" role="tablist" aria-label="Supported AI harnesses and subscriptions">
        <div class="ais-ring" data-role="ring" aria-hidden="true"></div>
        ${HARNESSES.map(
          (item, i) => `
          <button class="ais-tile" type="button" role="tab" data-idx="${i}" aria-selected="${i === 0}">
            <span class="ais-tile__mk" data-brand="${item.id}">${item.mark}</span>
            <span class="ais-tile__nm">${item.short}</span>
          </button>`,
        ).join("")}
      </div>
      <div class="ais-readout" aria-live="polite">
        <span class="ais-readout__who">
          <span class="ais-readout__dot" aria-hidden="true"></span>
          <span data-role="name">${first.name}</span>
        </span>
        <span class="ais-readout__sep" aria-hidden="true">·</span>
        <span class="ais-readout__plan" data-role="plan">${first.plan}</span>
        <span class="ais-readout__tag" data-role="tag">${first.tag}</span>
      </div>
    </div>
  `;

  const tiles = Array.from(root.querySelectorAll<HTMLButtonElement>(".ais-tile"));
  const ring = root.querySelector<HTMLElement>('[data-role="ring"]');
  const nameEl = root.querySelector<HTMLElement>('[data-role="name"]');
  const planEl = root.querySelector<HTMLElement>('[data-role="plan"]');
  const tagEl = root.querySelector<HTMLElement>('[data-role="tag"]');

  let activeIdx = 0;
  let autoCycle = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const CYCLE_MS = 2400;
  let visible = false;
  let timer = 0;

  const stopAuto = (): void => {
    window.clearInterval(timer);
    timer = 0;
  };

  const syncAuto = (): void => {
    if (autoCycle && visible && !document.hidden) {
      if (!timer) {
        timer = window.setInterval(() => {
          if (!autoCycle || !visible || document.hidden) return;
          select((activeIdx + 1) % HARNESSES.length, false);
        }, CYCLE_MS);
      }
    } else {
      stopAuto();
    }
  };

  const select = (idx: number, userTriggered = false): void => {
    activeIdx = idx;
    if (userTriggered) {
      autoCycle = false;
      stopAuto();
    }
    const item = HARNESSES[idx];
    if (!item) return;

    tiles.forEach((tile, i) => tile.setAttribute("aria-selected", String(i === idx)));
    if (ring) ring.style.transform = `translate3d(calc(${idx} * (100% + 10px)), 0, 0)`;
    if (nameEl) nameEl.textContent = item.name;
    if (planEl) planEl.textContent = item.plan;
    if (tagEl) tagEl.textContent = item.tag;
  };

  for (const tile of tiles) {
    tile.addEventListener("click", () => select(Number(tile.dataset["idx"] ?? 0), true));
  }
  select(0, false);

  if (!autoCycle) return;

  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        visible = entries[0]?.isIntersecting === true;
        syncAuto();
      },
      { threshold: 0.05 },
    );
    io.observe(root);
  } else {
    visible = true;
    syncAuto();
  }
  document.addEventListener("visibilitychange", syncAuto);
}
