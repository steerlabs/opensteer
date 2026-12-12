# Phone browser fixtures

TypeScript, Swift and Kotlin share these protocol examples. To regenerate both
sets, run the [ticket](../src/portable.test.ts) and
[descriptor](../../../apps/mobile/src/phone-browser/descriptor.test.ts) tests
from the repository root.

```sh
OPENSTEER_WRITE_PHONE_VECTORS=1 pnpm exec vitest run packages/browser-core/src/portable.test.ts apps/mobile/src/phone-browser/descriptor.test.ts
```
