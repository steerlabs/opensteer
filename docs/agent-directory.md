# Verified Agent Directory

Account serves a signed list of verified agents at `GET /v1/agent-directory` (`Cache-Control: public, max-age=300`) so Homes verify known OAuth redirect origins without fetching agent-supplied URLs.

## Operator CLI

Ships in the Account image as `dist/agent-directory-operator-main.js` (requires write access via `OPENSTEER_CONTROL_PLANE_DATABASE_URL`). Run `node dist/agent-directory-operator-main.js --help` for subcommands, entry schema, and seed-loading from [deploy/account/agent-directory.seed.json](../deploy/account/agent-directory.seed.json).

## Trust boundary

- Account signs the directory with Ed25519; signatures protect against cache tampering and rollback (monotonic `revision` + `issuedAt`, 24-hour validity), **not** against a compromised Account origin (which controls the signing keys).
- Account retains prior public keys during rotation so Homes refresh keys cleanly on new key IDs.
- A Home without a usable cached copy waits up to 2 s on first consent, then proceeds unverified.
- Removing an origin withdraws future verification while preserving original consent evidence; pending consent re-prompts if verification changes before approval.
