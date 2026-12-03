import "./cursor.css";
import { AGENT_MARK, GEMINI_PLAIN, LOGOS } from "../../logos.js";

/**
 * The two pointers that share a web page in the film's Opensteer scenes: the agent's cursor,
 * styled in that AI's own brand colour with live action pills showing what it is doing right now,
 * and the person's own pointer, which switches cleanly between "You", "You · Aligning chart",
 * and "You · from iPhone" during remote phone control.
 */
const AIS = {
  // Alex's own agents, named for their jobs.
  sales: ["Sales agent", AGENT_MARK],
  deck: ["Deck agent", AGENT_MARK],
  chatgpt: ["ChatGPT", LOGOS.chatgpt],
  claude: ["Claude", LOGOS.claude],
  gemini: ["Gemini", GEMINI_PLAIN],
  grok: ["Grok", LOGOS.grok],
} as const;

export interface CursorAction {
  readonly at: number;
  readonly to?: number;
  readonly text: string;
  readonly phone?: true;
}

const ARROW = `<svg class="fc__arrow" viewBox="0 0 16 18" aria-hidden="true"><path d="M2 2 2 15.2 5.6 11.9 8.1 17.3 10.4 16.3 8 11 13 10.7Z" fill="currentColor" stroke="#fff" stroke-linejoin="round" stroke-width="1.5"/></svg>`;
const PHONE_GLYPH = `<svg class="fc__phone" viewBox="0 0 12 16" aria-hidden="true"><rect x="2" y="1" width="8" height="14" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5 12.6h2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;

const rings = (clicks: readonly number[]): string =>
  clicks.map((share) => `<i class="fc__ring" style="--fc-click:${share}"></i>`).join("");

const dock = (
  cls: string,
  who: string,
  actions: readonly CursorAction[],
  baseUntil?: number,
): string => {
  if (actions.length === 0) {
    return `<span class="fc__dock"><span class="${cls}"><span class="fc__who">${who}</span></span></span>`;
  }
  const base =
    baseUntil !== undefined
      ? `<span class="${cls} fc__pill fc__pill--base" style="--fc-to:${baseUntil}"><span class="fc__who">${who}</span></span>`
      : "";
  const steps = actions
    .map(
      ({ at, to, text, phone }) =>
        `<span class="${cls} fc__pill${to === undefined ? " fc__pill--hold" : ""}${phone ? " fc__pill--phone" : ""}" style="--fc-at:${at}${to === undefined ? "" : `;--fc-to:${to}`}"><span class="fc__who">${phone ? PHONE_GLYPH : ""}${who}</span><span class="fc__act">${text}</span></span>`,
    )
    .join("");
  return `<span class="fc__dock">${base}${steps}</span>`;
};

export const agentCursor = (
  ai: keyof typeof AIS,
  clicks: readonly number[] = [],
  actions: readonly CursorAction[] = [],
  extraClass = "",
): string =>
  `<div class="fc fc--agent${extraClass ? ` ${extraClass}` : ""}" data-ai="${ai}">${ARROW}${dock("fc__name", `${AIS[ai][1]}<span>${AIS[ai][0]}</span>`, actions)}${rings(clicks)}</div>`;

export const youCursor = (
  clicks: readonly number[] = [],
  actions: readonly CursorAction[] = [],
  baseUntil?: number,
  extraClass = "",
): string =>
  `<div class="fc fc--you${extraClass ? ` ${extraClass}` : ""}">${ARROW}${dock("fc__you", `<span>You</span>`, actions, baseUntil)}${rings(clicks)}</div>`;
