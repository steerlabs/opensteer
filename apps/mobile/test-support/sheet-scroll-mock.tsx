import type { ReactNode } from "react";

/*
 * A route sheet's scrolling frame (`src/ui/sheet-scroll.tsx`) as a DOM stand-in, for
 * `vi.mock("…/ui/sheet-scroll.js", () => import(…))`: the bar, then the content, in order. Its
 * gutters, its safe area and where it stands under a native bar are `sheet-scroll`'s own tests to
 * check.
 */
export function SheetScroll(props: {
  readonly bar: ReactNode;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <div data-scroll="">
      {props.bar}
      {props.children}
    </div>
  );
}

export function SheetGroup(props: {
  readonly children: ReactNode;
  readonly label?: string;
}): ReactNode {
  return (
    <section>
      {props.label === undefined ? null : <h2>{props.label}</h2>}
      {props.children}
    </section>
  );
}

export function SheetRail(props: { readonly children: ReactNode }): ReactNode {
  return <div>{props.children}</div>;
}

export const sheetRow = {};
export const sheetRowPressed = {};
