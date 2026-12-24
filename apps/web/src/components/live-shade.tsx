import { observeOffscreenCssAnimation } from "../lib/visible-animation.js";

/**
 * The slow light that passes across the words of work under way, drawn as a shade of the ground
 * sliding over them (`.live-shade`). It goes last inside the element that holds the words, and
 * adds nothing to what they say.
 */
export function LiveShade() {
  return <span aria-hidden className="live-shade" ref={observeOffscreenCssAnimation} />;
}
