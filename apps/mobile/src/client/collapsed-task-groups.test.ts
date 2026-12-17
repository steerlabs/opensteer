import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { createId } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { createCollapsedTaskGroups } from "./collapsed-task-groups.js";

it("restores this phone's collapsed groups and keeps taps made during the first read", async () => {
  const files = new MemoryPrivateFilesystem();
  const path = "/private/groups.json";
  const id = createId("taskGroup");
  const other = createId("taskGroup");
  const store = createCollapsedTaskGroups(files, path);
  store.toggle(id);
  await vi.waitFor(async () => expect(await files.readFile(path, 4096)).not.toBeNull());
  const restored = createCollapsedTaskGroups(files, path);
  restored.toggle(other);
  await vi.waitFor(() => expect(restored.getSnapshot()).toEqual(new Set([id, other])));
  restored.toggle(id);
  await vi.waitFor(async () => {
    const bytes = await files.readFile(path, 4096);
    expect(JSON.parse(new TextDecoder().decode(bytes!)).collapsed).toEqual([other]);
  });
});
