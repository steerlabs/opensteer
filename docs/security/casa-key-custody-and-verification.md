# CASA key custody and verification

## Assessment scope

Google assigns AL1 or AL2 after restricted-scope verification (both use an authorized lab; AL2 covers app, infra, and user-data stores). Track assigned level, due date, OAuth projects/client IDs, lab scope/framework revision, retest dates, Letter of Validation submission, and annual revalidation. [Google security assessment](https://support.google.com/cloud/answer/13465431?hl=en) · [ADA CASA process](https://appdefensealliance.dev/casa/casa-start)

## Host wrapping key custody

- **Desktop Personal:** seals the 32-byte key with Electron `safeStorage` in `credential-keys/host-credential-key.v1.json` (bound to deployment ID; Linux basic-text/unknown backends refused) and passes the unwrapped key once over the startup pipe. On macOS, verify Time Machine exclusion with `tmutil isexcluded "$CREDENTIAL_KEY_DIRECTORY"` and confirm absence in a fresh backup.
- **Standalone Personal / Home:** provision `OPENSTEER_CREDENTIAL_KEY_PATH` from the approved secret store on a private mount excluded from database backup payloads; document secret-store and backup access.
- **Recovery / rotation:** never replace a live wrapping key in place as recovery. Preserve the envelope, DB, and OS keystore access when diagnosing canary/key errors. Authorized downgrades to legacy `host/credentials.key` builds require restoring the identical key bytes. Key destruction is end-of-life (makes all credentials under that key unrecoverable once every key copy is gone).

## Restore a Personal database

Snapshots exclude the wrapping key and carry an `opensteer-oauth-restore-required` marker so Desktop refuses to boot restored OAuth grants. Apply this offline recovery to any snapshot or standalone SQL restore:

1. Stop Opensteer and PostgreSQL. Set the current DB directory aside and restore the snapshot with the compatible PostgreSQL version. If the copy predates the marker, create a regular file `opensteer-oauth-restore-required` at the root of the restored PostgreSQL directory. Leave the key custody store intact.
2. Start **only** the restored PostgreSQL cluster on a private local endpoint (Host, Runners, and connectors stopped).
3. Run the offline OAuth scrub:
   ```sh
   psql -X --no-password --set=ON_ERROR_STOP=1 --dbname "$RESTORE_DB" \
     --file scripts/security/reset-restored-personal-oauth.sql
   ```
   (Clears plugin OAuth grants, tied projections, and pending auth attempts; preserves non-OAuth keys.)
4. Stop maintenance PostgreSQL, remove `opensteer-oauth-restore-required` from the restored cluster only, retain the original snapshot per retention policy, start the compatible app, and verify restored OAuth accounts require explicit reconnect. On failure, leave the marker in place and keep the Home offline.

Historical ciphertext remains in retained snapshots/WAL until those copies expire; record retention and legal holds per backup class. Demonstrate restore/revocation/key-mismatch evidence with synthetic identities and PostgreSQL 17 ([personal-database-snapshot-journey.ts](../../apps/desktop/scripts/personal-database-snapshot-journey.ts)).

## Source and staging verification

Run from the exact release commit (`node scripts/security/casa-readiness-check.mjs --help`):

```sh
pnpm install --frozen-lockfile
node --test scripts/security/casa-readiness-check.test.mjs
node scripts/security/casa-readiness-check.mjs --rendered-account "$ACCOUNT_RENDERED_YAML"
```

Capture external scan evidence on the same commit and immutable image digests (record tool/rule versions, vuln DB timestamps, report hashes):

| Check        | Command / evidence                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Secrets/deps | CI Gitleaks run, `pnpm audit --prod --audit-level=high`, CI Go vuln reports, OS/native runtime inventory.                                                                            |
| SAST         | `semgrep scan --config "$PINNED_RULES" --sarif --output "$EVIDENCE_DIR/semgrep.sarif" --error` + manual trace of PKCE/state, redirect allowlists, logging, tenant/key/restore gates. |
| Images       | `trivy image --scanners vuln --severity HIGH,CRITICAL --exit-code 1 --format json --output "$EVIDENCE_DIR/account-image.json" "$ACCOUNT_IMAGE_DIGEST"` + SBOMs.                      |
| Staging DAST | Passive OWASP ZAP over authorized synthetic workflows (signed-out, owner, second-tenant) covering Account, Portal, and Homes; redact tokens/cookies/payloads before sharing.         |

Independently verify live staging edge TLS, HSTS/CSP/referrer/permissions headers, cookie flags, NetworkPolicy dataplane enforcement, Workload Identity/Secret Manager/DB roles, and absence of synthetic token/Workspace canaries in logs.

## Authorized lab evidence package

Deliver per lab format: assessed SHA/digests, tool versions, staging endpoints, OAuth scopes/project IDs, data-flow & key-custody diagrams, scope-to-tool and retention maps, custody/exclusion/restore proofs, scan + manual reports with finding dispositions/exceptions, incident/Google notification contacts, and confirmed lab submission to Google before enabling restricted scopes.
