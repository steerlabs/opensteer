// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import {
  click,
  client,
  element,
  mount,
  pressEnter,
  typeInto,
  until,
} from "./workspace.interaction.test-support.js";

it.each(["untouched", "reverted", "matching the new title", "edited"])(
  "handles a title change while Rename is open with the field %s",
  async (draft) => {
    let id = "";
    await mount((source) => {
      id = source
        .getSnapshot()
        .threads.find((thread) => thread.purpose === "task" && thread.listed)!.id;
      return `/tasks/${id}`;
    });
    await click(element(".conv-header__menu"));
    await click(
      [...document.querySelectorAll(".conversation-menu .picker__row")].find(
        (row) => row.querySelector(".picker__label")?.textContent === "Rename…",
      )!,
    );
    const field = element<HTMLInputElement>('input[aria-label="Task title"]');
    const original = field.value;
    if (draft === "reverted") {
      await typeInto(field, "Temporary title");
      await typeInto(field, original);
    }
    if (draft === "matching the new title") await typeInto(field, "Pier walk");
    if (draft === "edited") await typeInto(field, "  Harbor walk  ");

    // Another window renames this same task while the original field stays mounted.
    await act(async () => client.renameThread(id, "Pier walk"));
    await until("The sidebar never received the new title", () => {
      expect(element(`.side-task[data-thread-id="${id}"]`).textContent).toContain("Pier walk");
    });
    expect(element('input[aria-label="Task title"]')).toBe(field);
    const rename = vi.spyOn(client, "renameThread");
    await pressEnter(field);
    if (draft === "edited") {
      expect(rename).toHaveBeenCalledExactlyOnceWith(id, "Harbor walk");
    } else {
      expect(rename).not.toHaveBeenCalled();
    }
    expect(field.isConnected).toBe(false);
    expect(client.getSnapshot().threads.find((thread) => thread.id === id)?.title).toBe(
      draft === "edited" ? "Harbor walk" : "Pier walk",
    );
  },
);
