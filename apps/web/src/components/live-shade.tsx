import { observeOffscreenCssAnimation } from "../lib/visible-animation.js";

/**
 * Goes last inside the element that holds the words of work under way. On solid ground the light
 * that passes across them is this shade of that ground (`.live-shade`); anywhere else it is in the
 * words themselves. Either way it rests while they are out of view, and adds nothing to what they
 * say.
 */
export function LiveShade() {
  return <span aria-hidden className="live-shade" ref={observeWords} />;
}

const observeWords = (shade: HTMLElement | null) =>
  observeOffscreenCssAnimation(shade?.parentElement ?? null);
