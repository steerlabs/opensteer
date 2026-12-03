/**
 * How long each Opensteer scene's work lasts, in milliseconds. A scene's steps are written as
 * shares of its work (see workspace.ts), so the film (fleet.ts) and anything paced in real time
 * (a pointer's travel, pointer.ts) read the same number from here.
 */
export const WORK_MS = { sales: 16000, deck: 16900, phone: 9000 } as const;

/** A moment of a scene, given in milliseconds, as a share of that scene's work. */
export const shareOf = (scene: keyof typeof WORK_MS, ms: number): number =>
  Number((ms / WORK_MS[scene]).toFixed(5));
