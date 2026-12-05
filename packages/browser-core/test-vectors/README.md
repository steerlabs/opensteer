# Phone browser wire vectors

Shared cross-language fixtures tested by TypeScript, Swift, and Kotlin (the only check that phone
native allowlists match the protocol — change field names on all sides).

Regenerate with `OPENSTEER_WRITE_PHONE_VECTORS=1` via `src/portable.test.ts` (`attach-tickets.v1.json`)
or `apps/mobile/src/phone-browser/descriptor.ts` (`phone-descriptors.v1.json`). Media-link vectors
live in `packages/media/fixtures/wire-vectors.json`.
