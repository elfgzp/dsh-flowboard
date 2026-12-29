# Verification records

Keep each change's validation report, setup notes and reviewed screenshots with the component they test. Link them from the component's documentation. Record the tested version, exact scope, reproducible steps, pass and failure counts, and anything unverified. Distinguish synthetic demos from actual end-to-end runs.

Use isolated fixtures. Keep original captures, browser profiles, logs and credentials outside this repository. Remove names, addresses, internal terminology, machine paths and request or session identifiers before staging. Inspect the rendered copy of every screenshot and its metadata. Replace the original pixels in sensitive regions permanently. Never rely on a removable overlay.

Only record the SHA-256 of an image after review. Open every local report link and check the package contents before publishing. Keep the private exclusion list outside the repository.
Use docs/validation/ and its approved.sha256 list. Run `node scripts/check-hygiene.mjs` and `node scripts/check-public.mjs`. Pass an external policy through FLOWBOARD_PRIVATE_TERMS_FILE.
