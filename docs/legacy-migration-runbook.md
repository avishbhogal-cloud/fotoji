# Legacy event migration runbook

The migration converts each legacy user-level gallery into an ordinary `events/legacy_<uid>` document and links its uploads, invites, and pending reservations with `eventId`. The ID is deterministic for idempotency, but runtime behavior does not infer legacy status from that prefix. Source user fields are retained and nothing is deleted.

## Pre-migration

1. Freeze application writes for the short cutover window.
2. Export/backup Firestore and record its location, project ID, timestamp, current application commit, rules version, and document counts.
3. Use isolated least-privilege credentials and explicitly set `FIREBASE_PROJECT_ID` and `FIREBASE_SERVICE_ACCOUNT`. Confirm neither points at production during staging rehearsal.

## Dry run and reconciliation

From `backend/`, run `node scripts/migrate-legacy-events.js`. Dry-run is the default. Save the JSON summary and reconcile `legacyUsers`, event creates/existing events, uploads, invites, pending reservations, default event changes, and counter mismatches against independent collection counts. Investigate discrepancies before applying.

## Apply and cutover

After approval, run `node scripts/migrate-legacy-events.js --apply`. Run the dry-run again: it should report no pending links, creates, default changes, or counter mismatches. Execute the staging smoke test, particularly migrated dashboard upload queries. Only then switch an isolated staging frontend to the migrated backend/rules.

Pending reservations retain their exact signed `publicId`, folder, owner, expiry, and status; only their `eventId` is added. Invites retain their token hash and lifecycle fields; plaintext tokens are never created by migration.

## Rollback

The migration is additive, so the old user-level fields remain available. If validation fails, roll the application artifact and rules back to the recorded commit, keep writes frozen, and restore the pre-migration export if any additive records must be removed. Do not manually delete a subset: that can orphan reservations or uploads. Record all recovery actions and rerun reconciliation.
