import { test } from "node:test";
import assert from "node:assert/strict";
import { requireManualRelease } from "./ios-manual-release.mjs";

test("only creates or updates the exact iOS version and requires Apple's confirmation", async () => {
  const version = "0.1.920";
  const attributes = { platform: "IOS", versionString: version };
  for (const initial of [undefined, "AFTER_APPROVAL", "MANUAL"]) {
    let writes = 0;
    await requireManualRelease(version, async (path, method, data) => {
      if (!method) {
        assert.equal(
          path,
          `apps/6790934479/appStoreVersions?filter[platform]=IOS&filter[versionString]=${version}`,
        );
        return {
          data: initial ? [{ id: "123", attributes: { ...attributes, releaseType: initial } }] : [],
        };
      }
      writes++;
      assert.equal(method, initial ? "PATCH" : "POST");
      assert.equal(path, initial ? "appStoreVersions/123" : "appStoreVersions");
      assert.equal(data.attributes.releaseType, "MANUAL");
      if (!initial) assert.deepEqual(data.attributes, { ...attributes, releaseType: "MANUAL" });
      return { data: { attributes: { ...attributes, ...data.attributes } } };
    });
    assert.equal(writes, initial === "MANUAL" ? 0 : 1);
  }
  await assert.rejects(
    requireManualRelease(version, async () => ({ data: [] })),
    /did not confirm/,
  );
});
