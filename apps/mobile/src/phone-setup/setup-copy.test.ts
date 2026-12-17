import { describe, expect, it } from "vitest";
import { removedCopy } from "./removed-copy.js";
import { setupDisclosure } from "./setup-view.js";

describe("what setting up this phone says it shares", () => {
  it("names the screen as its own choice, made only with screen control", () => {
    const disclosure = setupDisclosure("Alex's Mac", "OpenAI", "phone");
    expect(disclosure).toBe(
      "What your agent reads here goes to Alex's Mac and may go to OpenAI. Nothing else on this phone is shared: not other apps, files or messages. Its screen is shared only if you turn on screen control.",
    );
  });
});

describe("the phone its Opensteer removed", () => {
  it("names the phone and says plainly what is left", () => {
    expect(
      removedCopy({ name: "Pixel 9", noun: "phone", deploymentName: "Studio Mac mini" }),
    ).toEqual({
      title: "Pixel 9 was removed from Studio Mac mini",
      body: "The Opensteer app is signed out. Nothing on this phone is shared.",
    });
  });

  it("says this phone when an older build kept no name", () => {
    for (const name of [undefined, null, ""])
      expect(removedCopy({ name, noun: "iPhone", deploymentName: "Home" }).title).toBe(
        "This iPhone was removed from Home",
      );
  });
});
