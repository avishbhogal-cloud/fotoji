# FOTOJI production data cleanup

The Firebase project ID remains `fotoji-staging`; the display-name rename does not change that immutable ID. The cleanup tool is [cleanup-fotoji-staging.js](../backend/scripts/cleanup-fotoji-staging.js).

## Dry run

Use a FOTOJI Production service-account JSON supplied out-of-band, or explicitly selected ADC. Never use `backend/serviceAccountKey.json`: it belongs to the legacy Events In project.

```sh
cd backend
export FIREBASE_PROJECT_ID=fotoji-staging
export GOOGLE_APPLICATION_CREDENTIALS="/secure/path/fotoji-production-service-account.json"
node scripts/cleanup-fotoji-staging.js > /secure/path/fotoji-cleanup-inventory.json
```

The report inventories known top-level collections and recursively counts subcollections, identifies test-event candidates by test/staging metadata or names, counts dependent records and orphan upload records, and never prints token hashes or credentials. It does not delete anything.

## Backup and approved execution

The tool writes type-preserving JSON backups before each explicitly named event is deleted. Backups must be stored outside the repository with restrictive permissions and retained until recovery is verified. Cloudinary deletion is deliberately separate: each upload `publicId` must be individually matched to a backed-up Firestore upload record and confirmed to be inside the `fotoji-staging` namespace before deletion.

After reviewing the dry-run report, the exact execution command is:

```sh
cd backend
export FIREBASE_PROJECT_ID=fotoji-staging
export GOOGLE_APPLICATION_CREDENTIALS="/secure/path/fotoji-production-service-account.json"
export FOTOJI_CLEANUP_CONFIRM=DELETE-FOTOJI-STAGING-TEST-DATA
export FOTOJI_BACKUP_DIR="/secure/path/fotoji-backups/$(date +%Y%m%d-%H%M%S)"
node scripts/cleanup-fotoji-staging.js --apply EVENT_ID_1 EVENT_ID_2 EVENT_ID_3 EVENT_ID_4 EVENT_ID_5
```

Do not run that command until the owner approves the specific event IDs. It never deletes authentication users, the owner profile, permissions, rules, indexes, hosting, domains or unrelated collections. Cloudinary cleanup requires a separate reviewed command/process and must not use a caller-supplied public ID.

## Production transition

Reuse the renamed Firebase project, existing service account, Firebase Hosting site and verified domain connections. Update only the environment configuration and deployment labels after the cleanup and recovery check. Keep Cloudinary production namespace, SMTP, PayFast and Razorpay credentials scoped to FOTOJI; do not point anything at legacy Events In.
