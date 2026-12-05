import { emptyRunPlacePicture, type RunPlacePicture } from "@opensteer/client/host";
import { createContext, useContext, type ReactNode } from "react";

interface RunPlacePictures {
  readonly picture: RunPlacePicture;
}

const RunPlacePicturesContext = createContext<RunPlacePictures>({
  picture: emptyRunPlacePicture,
});

/** The conversation's Run place picture, as its pane-level owner holds it. */
export function useRunPlacePictures(): RunPlacePictures {
  return useContext(RunPlacePicturesContext);
}

/**
 * Gives every form of a conversation's Run place the shared owner's picture state: whether its
 * pixels count and are current. Each form draws the place's media target itself
 * (`PlacePicture`), whatever kind of place it is, and reports what it drew to the owner.
 */
export function RunPlacePictureScope({
  children,
  picture,
}: {
  readonly children: ReactNode;
  readonly picture: RunPlacePicture;
}) {
  return <RunPlacePicturesContext value={{ picture }}>{children}</RunPlacePicturesContext>;
}
