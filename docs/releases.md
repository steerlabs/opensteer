# Builds and releases

Release builders consume a green `main` SHA ([release.yml](../.github/workflows/release.yml), [desktop-builds skill](../.agents/skills/desktop-builds/SKILL.md)). Tim performs every credential operation; agents never read or operate on key material.

For unsigned local packages, see [apps/desktop/README.md](../apps/desktop/README.md). Never run two copies of a signed local install against the same Personal data directory.

## Signing

Distribution requires Developer ID Application (never Apple Development), hardened runtime, secure timestamps, notarization, and stapling. Keep signing JSON outside the checkout.

- Passwords' keychain group requires a Developer ID provisioning profile for `<teamId>.com.opensteer.passwords` in `OPENSTEER_PASSWORDS_PROVISIONING_PROFILE` (a certificate alone grants no keychain access; create both in the [Apple Developer Program portal](https://developer.apple.com/help/account/certificates/create-developer-id-certificates)).
- Release passkeys would require `OPENSTEER_PASSKEYS_PROFILE` and `OPENSTEER_PASSKEYS_ENTITLEMENTS`; neither is supplied in release workflows, so the shipped app embeds no main-app profile.
- A fork must change the builder `appId`, [macos-release-identity.cjs](../apps/desktop/scripts/macos-release-identity.cjs), helper bundle IDs/peer requirements, Passwords' worker ID/keychain group, and OAuth callbacks together.

## Release and update invariants

- **Never backfill an older insider after a newer one:** Squirrel's Beta Atom feed selects the first eligible entry, not the highest version, so always publish in order with every asset ready.
- **Immutable GitHub releases:** must stay enabled in GitHub repository settings; Stable promotion refuses mutable insider provenance.
- **Channels:** Stable uses channel `latest` (`desktop-vX.Y.Z` tags, GitHub Latest); Beta uses channel `insider` (`vX.Y.Z-insider` prereleases — never channel `beta`, which accepts legacy semver stable tags).
- **Shipped Markdown:** `THIRD_PARTY_NOTICES.md` and `apps/runner/agent-skills/**` are build inputs — never exclude `**/*.md` in [release-plan.mjs](../.github/scripts/release-plan.mjs).
- **YAML asset URLs:** keep bare filenames so the GitHub updater provider derives paths from its embedded host.
- **Install command:** `curl -fsSL https://github.com/steerlabs/opensteer/releases/latest/download/install.sh | sh` (Apple silicon, macOS 13+).

## Tim's one-time setup and rotation

GitHub environments (Tim configures both; agents change no settings):

- `release`: holds signing secrets, **no required reviewer** (so insiders build automatically); deployment refs `main`, `desktop-v*`, `v*-insider`.
- `publish`: **no secrets**, required reviewer `timjang3` (gates Stable publication).

| Secret                                        | Contents and rotation                                                                                                                                                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CSC_LINK`, `CSC_KEY_PASSWORD`                | Base64 Developer ID Application `.p12` holding only that identity and key (Keychain Access → My Certificates → Developer ID Application → Export Items), and its export password. Rotate together. |
| `APPLE_API_KEY_P8`                            | Raw App Store Connect `.p8`, **not base64** (Team Key with Developer access: Users and Access → Integrations → App Store Connect API, downloadable once).                                          |
| `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`        | That key's Key ID and Issuer ID. Rotate with the key, practice-build, then revoke the old key.                                                                                                     |
| `OPENSTEER_AGENT_PHONE_KEYSTORE_BASE64`       | Base64 permanent PKCS#12 Agent Phone keystore. **Never change its signer** (strands installed phones and fails pinned signer check); only re-export/re-encrypt.                                    |
| `OPENSTEER_AGENT_PHONE_KEYSTORE_PASSWORD`     | Store and key password, kept equal.                                                                                                                                                                |
| `MACOS_PASSWORDS_PROVISIONING_PROFILE_BASE64` | Base64 Developer ID profile "Opensteer Passwords Developer ID v1" for `B47U2LLKHW.com.opensteer.passwords` (Apple Developer → Profiles). Regenerate on cert/profile renewal.                       |
| `MACOS_APP_PROVISIONING_PROFILE_BASE64`       | Main-app profile "Opensteer Developer ID v1" for `B47U2LLKHW.com.opensteer.opensteer` — kept but **unused** (app embeds no profile).                                                               |

Variables (`release` env): `APPLE_TEAM_ID=B47U2LLKHW`, `OPENSTEER_AGENT_PHONE_KEY_ALIAS=opensteer-agent-phone`. No trailing newline; upload via stdin and delete local encoded copies:

```sh
umask 077; base64 < DeveloperID.p12 > CSC_LINK.txt   # delete afterwards
gh secret set CSC_LINK --env release --repo steerlabs/opensteer < CSC_LINK.txt
gh variable set APPLE_TEAM_ID --env release --repo steerlabs/opensteer --body B47U2LLKHW
```

## Personal database snapshots

Desktop snapshots the stopped PostgreSQL cluster before migrating ([personal-database-snapshot.ts](../apps/desktop/src/supervisor/personal-database-snapshot.ts)) as a migration guard, not a disk backup. Snapshots exclude native browser storage (restoring runtime storage backwards is unsupported).

To restore a snapshot: stop Opensteer and PostgreSQL, set the current database directory aside, restore the snapshot directory, and complete [Personal snapshot OAuth recovery](security/casa-key-custody-and-verification.md#restore-a-personal-database) before starting the compatible app version (an older binary alone is not a restore, and a newer binary will rerun the migration).

## Account service

`deploy-account.sh` deploys Account automatically before each insider publishes (never hand-deploy). Rollback is **forward-only** once a release has migrated: both Account and Host refuse databases with unknown migrations (roll forward with a fix, or restore the pre-migration DB snapshot together with the earlier image). Because new pods migrate while the previous release still serves, expand first and drop/rename only after no running release reads the old shape.

Outside this repo:

- GitHub `account` environment (`main` only) holds `ACCOUNT_*` deployment variables and is the sole caller admitted by GCP Workload Identity.
- Its deployer service account may push to the Account Artifact Registry, connect to the target GKE cluster, and modify only Account objects in `opensteer-system`.
- Cluster, Cloud SQL, edge, Secret Manager secrets, live Kustomize overlays, and IAM live in the private `opensteer-infra` repository.
