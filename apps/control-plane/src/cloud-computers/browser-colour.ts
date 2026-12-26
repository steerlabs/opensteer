/** The colours that a computer's further browsers share. Its main one has 0 to itself. */
const colours = 8;

/** The colour an ID leads to: FNV-1a over its bytes, folded once, for the low bits alone repeat. */
function ownColour(browserId: string): number {
  let hash = 2166136261;
  for (const byte of Buffer.from(browserId)) hash = Math.imul(hash ^ byte, 16777619);
  return (((hash ^ (hash >>> 16)) >>> 0) % colours) + 1;
}

/**
 * A number for the colour of each of a computer's browsers, worked out here so that every app draws
 * the same. It takes the whole list in its order, erased ones too: each keeps its own colour, or the
 * next one that no earlier browser has. So a later browser changes nobody's colour, and neither does
 * a new name. Once all are taken, those of erased browsers are given again.
 */
export function browserColours(
  browsers: readonly {
    readonly browserId: string;
    readonly main: boolean;
    readonly erased?: boolean;
  }[],
): number[] {
  const earlier: { readonly colour: number; readonly erased: boolean }[] = [];
  return browsers.map(({ browserId, main, erased = false }) => {
    if (main) return 0;
    const own = ownColour(browserId);
    const next = (taken: typeof earlier) =>
      Array.from({ length: colours }, (_, step) => ((own - 1 + step) % colours) + 1).find(
        (colour) => !taken.some((one) => one.colour === colour),
      );
    const colour = next(earlier) ?? next(earlier.filter((one) => !one.erased)) ?? own;
    earlier.push({ colour, erased });
    return colour;
  });
}
