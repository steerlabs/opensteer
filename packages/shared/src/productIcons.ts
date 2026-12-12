/** Opensteer navigation icons shared by web, mobile and the product demo. Round strokes, 24×24. */
export const productIconPaths = {
  // A connected bot. Its plug bends left to leave the upper right clear for the status dot.
  agents:
    "M8 8.5h8a4 4 0 0 1 4 4v4a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4v-4a4 4 0 0 1 4-4Z" +
    "M9 13.25v2.5M15 13.25v2.5M2 14.5h2M20 14.5h2" +
    "M12 8.5V6a2 2 0 0 0-2-2H8M4 2.5H6.5a1.5 1.5 0 0 1 0 3H4",
} as const;

export type ProductIconName = keyof typeof productIconPaths;

export function isProductIcon(name: string): name is ProductIconName {
  return Object.hasOwn(productIconPaths, name);
}
