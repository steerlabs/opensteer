export interface RunPlacePicture {
  readonly placeKey: string | null;
  readonly usable: boolean;
  readonly fresh: boolean;
  readonly aspect: number | null;
}

export type RunPlacePictureReport =
  | {
      readonly kind: "drawn";
      readonly width: number;
      readonly height: number;
      /**
       * The place's view shows a picture from before its current media subscription (a poster,
       * its last picture or the tab's still), not the page, window or screen as it is now.
       */
      readonly stale?: boolean;
    }
  | { readonly kind: "cleared" };

export const emptyRunPlacePicture: RunPlacePicture = {
  placeKey: null,
  usable: false,
  fresh: false,
  aspect: null,
};
