import { describe, expect, it } from "vitest";
import { homeKindWords } from "./home-kind-copy.js";

describe("the one table of words for kinds of Home", () => {
  it("names each kind by where it lives", () => {
    expect(homeKindWords("this-mac")).toEqual({ label: "This computer" });
    expect(homeKindWords("mac")).toEqual({ label: "Computer" });
    expect(homeKindWords("cloud")).toEqual({ label: "Cloud Computer" });
    expect(homeKindWords("server")).toEqual({ label: "Server" });
    expect(homeKindWords("unknown")).toEqual({ label: "" });
  });
});
