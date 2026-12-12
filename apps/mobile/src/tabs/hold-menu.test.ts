import { describe, expect, it, vi } from "vitest";
import { holdMenuChoices, runHoldMenuChoice, type HoldMenuItem } from "./hold-menu.js";

/*
 * A card's held menu is one tree; a screen reader's actions and the platform's answer both name a
 * choice by its id alone. What can go wrong: a choice inside a named set is left out, is said
 * without its set ("Money" for "Add to group: Money"), or an id runs another choice.
 */

vi.mock("@expo/ui/community/menu", () => ({ MenuView: () => null }));

function menu(): { readonly items: readonly HoldMenuItem[]; readonly ran: string[] } {
  const ran: string[] = [];
  const run = (id: string) => () => void ran.push(id);
  return {
    items: [
      { id: "move", label: "Move…", onPress: run("move") },
      {
        choices: [
          { id: "group:a", label: "Money", onPress: run("group:a") },
          { id: "new-group", label: "New group…", onPress: run("new-group") },
        ],
        id: "group",
        label: "Add to group",
      },
      { destructive: true, id: "close", label: "Close tab", onPress: run("close") },
    ],
    ran,
  };
}

describe("a card's held menu", () => {
  it("lists every choice once, one inside a named set saying which", () => {
    expect(holdMenuChoices(menu().items).map(({ id, label }) => [id, label])).toEqual([
      ["move", "Move…"],
      ["group:a", "Add to group: Money"],
      ["new-group", "Add to group: New group…"],
      ["close", "Close tab"],
    ]);
  });

  it("runs exactly the choice an id names, wherever it is, and nothing for a set or a stranger", () => {
    const { items, ran } = menu();
    runHoldMenuChoice(items, "new-group");
    runHoldMenuChoice(items, "close");
    runHoldMenuChoice(items, "group");
    runHoldMenuChoice(items, "gone");
    expect(ran).toEqual(["new-group", "close"]);
  });
});
