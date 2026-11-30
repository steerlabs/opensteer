import type { ReactNode } from "react";

/*
 * The route sheets' one bar (`src/ui/sheet-bar.tsx`) as a DOM stand-in, for
 * `vi.mock("…/ui/sheet-bar.js", () => import(…))`: its title as the sheet's heading, the line
 * under it, Back where the sheet steps inside itself, and Close. Its own layout and look are
 * `sheet-bar`'s tests to check.
 */
export function SheetBar(props: {
  readonly back?: { readonly hint: string; readonly onPress: () => void };
  readonly detail?: string | null;
  readonly onClose: () => void;
  readonly title: string;
}): ReactNode {
  return (
    <header data-testid="sheet-bar">
      {props.back === undefined ? null : (
        <button aria-label="Back" onClick={props.back.onPress} type="button" />
      )}
      <h1>{props.title}</h1>
      {props.detail ? <p>{props.detail}</p> : null}
      <button aria-label="Close" onClick={props.onClose} type="button" />
    </header>
  );
}
