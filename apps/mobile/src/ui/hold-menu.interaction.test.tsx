// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContextMenuAction } from "../../modules/context-menu/index.js";
import type { HoldMenuItem } from "./hold-menu.js";

/*
 * What iOS is handed for a held card. What can go wrong: a choice inside a set is flattened or
 * dropped, a destructive or chosen one is not drawn so, a menu that offers nothing now still runs
 * one, or every redraw of a card sends its menu over the bridge again.
 */

interface Native {
  readonly actions: readonly ContextMenuAction[];
  readonly menuTitle?: string;
  readonly onAction: (event: { nativeEvent: { id: string } }) => void;
  readonly previewRadius: number;
}
const native = vi.hoisted(() => ({ drawn: [] as unknown[] }));
vi.mock("../theme.js", () => ({ radius: { md: 12 } }));
vi.mock("../../modules/context-menu/index.js", () => ({
  ContextMenu: (props: { readonly children: ReactNode }) => {
    native.drawn.push(props);
    return <div>{props.children}</div>;
  },
}));

const { HoldMenu } = await import("./hold-menu.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  native.drawn = [];
});

function draw(items: readonly HoldMenuItem[], disabled = false): Native {
  root ??= createRoot(document.createElement("div"));
  act(() =>
    root!.render(
      <HoldMenu
        disabled={disabled}
        items={items}
        menuRef={{ current: null }}
        previewRadius={16}
        title="A tab"
      >
        <i />
      </HoldMenu>,
    ),
  );
  return native.drawn.at(-1) as Native;
}

describe("a held card's menu on iOS", () => {
  const ran: string[] = [];
  const run = (id: string) => () => void ran.push(id);
  const items: readonly HoldMenuItem[] = [
    { icon: "pin", id: "pin", label: "Pin tab", onPress: run("pin") },
    {
      choices: [
        { id: "group:a", label: "Money", onPress: run("group:a"), selected: true },
        { id: "group:b", label: "Travel", onPress: run("group:b"), selected: false },
      ],
      id: "group",
      label: "Move to group",
    },
    { destructive: true, icon: "xmark.circle", id: "close", label: "Close tab" },
  ];

  it("is the same tree, with its title, its corner and each choice's own state", () => {
    const { actions, menuTitle, previewRadius } = draw(items);
    expect({ menuTitle, previewRadius }).toEqual({ menuTitle: "A tab", previewRadius: 16 });
    expect(actions).toEqual([
      { group: 0, id: "pin", systemImage: "pin", title: "Pin tab" },
      {
        choices: [
          { group: 0, id: "group:a", selected: true, systemImage: "", title: "Money" },
          { group: 0, id: "group:b", systemImage: "", title: "Travel" },
        ],
        group: 0,
        id: "group",
        systemImage: "",
        title: "Move to group",
      },
      {
        destructive: true,
        group: 0,
        id: "close",
        systemImage: "xmark.circle",
        title: "Close tab",
      },
    ]);
  });

  it("runs the choice picked, and none while it offers nothing", () => {
    ran.length = 0;
    draw(items).onAction({ nativeEvent: { id: "group:b" } });
    expect(ran).toEqual(["group:b"]);
    const off = draw(items, true);
    expect(off.actions.map(({ disabled }) => disabled)).toEqual([true, true, true]);
    expect(off.actions[1]!.choices!.every(({ disabled }) => disabled === true)).toBe(true);
    off.onAction({ nativeEvent: { id: "pin" } });
    expect(ran).toEqual(["group:b"]);
  });

  it("hands over the same actions while its choices are the same", () => {
    expect(draw(items).actions).toBe(draw(items).actions);
  });
});
