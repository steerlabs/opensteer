// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { placeInView, revealInList } from "./scroll-edges.js";

afterEach(() => {
  document.body.replaceChildren();
});

function rect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    width: 240,
    height,
    top,
    bottom: top + height,
    left: 0,
    right: 240,
    toJSON: () => ({}),
  };
}

function makeList(clientHeight: number, scrollTop = 0) {
  const list = document.createElement("ul");
  list.setAttribute("data-scroll-edges", "");
  list.style.borderTop = "1px solid transparent";
  list.style.borderBottom = "1px solid transparent";
  list.scrollTop = scrollTop;
  Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });
  list.getBoundingClientRect = () => rect(100, clientHeight + 2);
  document.body.append(list);
  return list;
}

function addHead(list: HTMLElement, restingTop: number, height: number) {
  const head = document.createElement("li");
  head.setAttribute("data-list-head", "");
  Object.defineProperties(head, {
    offsetParent: { configurable: true, get: () => list },
    offsetHeight: { configurable: true, get: () => height },
    offsetTop: {
      configurable: true,
      get: () =>
        head.style.position === "relative"
          ? restingTop
          : Math.max(
              list.scrollTop,
              Math.min(restingTop, list.scrollTop + list.clientHeight - height),
            ),
    },
  });
  list.append(head);
  return head;
}

function addRow(
  list: HTMLElement,
  {
    top,
    height,
    visualShift = 0,
    offsetParent = list,
  }: {
    readonly top: number;
    readonly height: number;
    readonly visualShift?: number;
    readonly offsetParent?: HTMLElement | null;
  },
) {
  const row = document.createElement("li");
  Object.defineProperties(row, {
    offsetParent: { configurable: true, get: () => offsetParent },
    offsetTop: { configurable: true, get: () => top },
    offsetHeight: { configurable: true, get: () => height },
  });
  row.getBoundingClientRect = () => rect(101 + top - list.scrollTop + visualShift, height);
  list.append(row);
  return row;
}

describe("placeInView", () => {
  it("places a newly arrived group and its first line from layout while sliding in", () => {
    const list = makeList(94, 918);
    addHead(list, 0, 30);
    const heading = addRow(list, { top: 66, height: 34, visualShift: -4 });
    const under = addRow(list, { top: 101, height: 33, visualShift: -4 });

    revealInList(under);
    revealInList(heading);

    expect(list.scrollTop).toBe(36);
  });

  it("brings heading and first line into view from the nearest edge when scrolled above", () => {
    const tight = makeList(94, 0);
    addHead(tight, 0, 30);
    const tightHeading = addRow(tight, { top: 66, height: 34, visualShift: -4 });
    const tightUnder = addRow(tight, { top: 101, height: 33, visualShift: -4 });
    revealInList(tightUnder);
    revealInList(tightHeading);
    expect(tight.scrollTop).toBe(36);

    const taller = makeList(119, 0);
    addHead(taller, 0, 30);
    const tallerHeading = addRow(taller, { top: 66, height: 34, visualShift: -4 });
    const tallerUnder = addRow(taller, { top: 101, height: 33, visualShift: -4 });
    revealInList(tallerUnder);
    revealInList(tallerHeading);
    expect(taller.scrollTop).toBe(15);
  });

  it("leaves the list still when both rows already stand in view", () => {
    const list = makeList(200, 0);
    addHead(list, 0, 30);
    const heading = addRow(list, { top: 66, height: 34, visualShift: -4 });
    const under = addRow(list, { top: 101, height: 33, visualShift: -4 });

    revealInList(under);
    revealInList(heading);

    expect(list.scrollTop).toBe(0);
  });

  it("brings a group at the foot into view from the nearest edge", () => {
    const list = makeList(119, 0);
    addHead(list, 0, 30);
    const heading = addRow(list, { top: 400, height: 34, visualShift: -4 });
    const under = addRow(list, { top: 435, height: 34, visualShift: -4 });

    revealInList(under);
    revealInList(heading);

    expect(list.scrollTop).toBe(350);
  });

  it("tracks a sticky heading moving from the foot to the top during reveal", () => {
    const list = makeList(94, 0);
    addHead(list, 152, 30);
    const heading = addRow(list, { top: 183, height: 34, visualShift: -4 });
    const under = addRow(list, { top: 218, height: 33, visualShift: -4 });

    revealInList(under);
    revealInList(heading);

    expect(list.scrollTop).toBe(153);
  });

  it("falls back to bounding boxes when a row's offsetParent is not the list", () => {
    const list = makeList(94, 0);
    const row = addRow(list, { top: 120, height: 34, offsetParent: null });

    placeInView(list, row);

    expect(list.scrollTop).toBe(60);
  });
});
