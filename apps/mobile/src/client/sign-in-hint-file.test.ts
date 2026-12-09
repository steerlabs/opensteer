import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { describe, expect, it } from "vitest";
import { createSignInHintFile } from "./sign-in-hint-file.js";

describe("createSignInHintFile", () => {
  it("persists a remembered provider hint and ignores invalid or unreadable files", async () => {
    const privateFiles = new MemoryPrivateFilesystem();
    const filePath = "/private/sign-in-hint.json";
    const file = createSignInHintFile({ filePath, privateFiles });

    await expect(file.read()).resolves.toBeNull();

    await file.write("apple");
    await expect(file.read()).resolves.toBe("apple");

    await file.write("google");
    await expect(file.read()).resolves.toBe("google");

    await file.write(null);
    await expect(file.read()).resolves.toBeNull();

    await privateFiles.writeFileAtomic(
      filePath,
      JSON.stringify({ schemaVersion: 1, provider: "other" }),
    );
    await expect(file.read()).resolves.toBeNull();

    await privateFiles.writeFileAtomic(filePath, "not json");
    await expect(file.read()).resolves.toBeNull();
  });
});
