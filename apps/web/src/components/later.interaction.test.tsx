// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { later, loadTheRest } from "./later.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const Page = ({ name }: { readonly name: string }) => <p>{`Page ${name}`}</p>;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
});
async function draw(node: React.ReactNode): Promise<HTMLElement> {
  const place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
  await act(async () => root!.render(node));
  return place;
}

it("draws at once, in the first render, when its code is already here", async () => {
  const Part = later(async () => Page);
  await Part.fetch();
  const place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
  act(() => root!.render(<Part name="one" />));
  expect(place.textContent).toBe("Page one");
});

it("stands in for itself until its code comes, however often a weak line loses it", async () => {
  vi.useFakeTimers();
  const load = vi
    .fn(async () => Page as React.ComponentType<{ readonly name: string }>)
    .mockRejectedValueOnce(new Error("lost"))
    .mockRejectedValueOnce(new Error("lost"));
  const Part = later(load, ({ name }) => <p>{`Waiting ${name}`}</p>);
  const place = await draw(<Part name="two" />);
  expect(place.textContent).toBe("Waiting two");
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(place.textContent).toBe("Page two");
  expect(load).toHaveBeenCalledTimes(3);
});

it("says so, with Reload, when its code cannot be had, and asks again for the next one", async () => {
  vi.useFakeTimers();
  let missing = true;
  const Part = later(async () => {
    if (missing) throw new Error("gone");
    return Page;
  });
  const place = await draw(<Part name="three" />);
  await act(() => vi.advanceTimersByTimeAsync(7_000));
  expect(place.textContent).toContain("Check your connection, then reload.");
  expect(place.querySelector("button")?.textContent).toBe("Reload");
  missing = false;
  await Part.fetch();
  act(() => root!.render(<Part name="three" key="again" />));
  expect(place.textContent).toBe("Page three");
});

it("brings the rest one part at a time", async () => {
  vi.useFakeTimers();
  let under = 0;
  let most = 0;
  const slow = async () => {
    most = Math.max(most, ++under);
    await new Promise((resolve) => setTimeout(resolve, 5));
    under--;
    return Page;
  };
  const parts = [later(slow), later(slow), later(slow)];
  const loaded = loadTheRest();
  await vi.advanceTimersByTimeAsync(100);
  await loaded;
  expect(parts.every((part) => part.here())).toBe(true);
  expect(most).toBe(1);
});
