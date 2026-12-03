import "./window.css";

export const svg = (box: string, body: string, cls = ""): string =>
  `<svg${cls ? ` class="${cls}"` : ""} viewBox="${box}" aria-hidden="true">${body}</svg>`;

/**
 * Timing. Every step of both windows is placed on the work's own clock: `at` is when it starts
 * and `d` how long it lasts, as fractions of var(--work). window.css turns them into an animation
 * delay and duration, so each step's end state is simply its last keyframe.
 */
export type Beat = { at: number; d?: number };
export const beat = ({ at, d }: Beat, n?: number): string =>
  `--at:${at}${d === undefined ? "" : `;--d:${d}`}${n === undefined ? "" : `;--n:${n}`}`;

/** Text typed one character at a time, inside whatever box holds it. */
export const typed = (text: string, b: Beat): string =>
  `<span class="film-v" style="${beat(b, [...text].length)}">${text}</span>`;
/** Something that appears at a moment, or is replaced at one. */
export const on = (body: string, at: number, cls = ""): string =>
  `<span class="film-on${cls ? ` ${cls}` : ""}" style="--at:${at}">${body}</span>`;
export const off = (body: string, at: number, cls = ""): string =>
  `<span class="film-off${cls ? ` ${cls}` : ""}" style="--at:${at}">${body}</span>`;
/** Several states of one spot, laid over each other. */
export const stack = (...layers: string[]): string =>
  `<span class="film-stack">${layers.join("")}</span>`;
