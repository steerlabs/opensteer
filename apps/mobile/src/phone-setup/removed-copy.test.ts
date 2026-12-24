import { describe, expect, it } from "vitest";
import { removedCopy } from "./removed-copy.js";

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
