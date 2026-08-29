# Phase 4 multi-event architecture

## Responsibilities and schema

`users/{uid}` is account identity only: email, server-owned admin authority,
timestamps and a convenience `defaultEventId`. Event plan, quota and lifecycle
authority do not belong on new user documents.

`events/{eventId}` contains `ownerId`, `name`, `status`, `planId`, `photoQuota`,
`uploadCount`, `pendingUploadCount`, `createdAt`, `updatedAt`, `expiresAt`, optional
`archivedAt`, `entitlementId`, `paymentCheckoutId`, and lifecycle metadata.
Event IDs are generated from 144 bits of cryptographic randomness.

New `uploads`, hashed `guest_upload_invites`, and single-use `pending_uploads`
records contain an explicit `eventId` and `ownerId`. Checkouts bind server-owned
plan terms to a future event ID. Payments record the immutable transaction;
`event_entitlements` records whether one event right is available or consumed.

## Entitlement decision

The safest interpretation of the existing product is one purchase equals one
event. A successful PayFast checkout provisions exactly one event and marks its
entitlement consumed. Replay reuses the checkout's stored event ID. Free account
registration creates exactly one 30-day, five-upload event. This phase does not
invent subscriptions or alter prices.

## Authorization

Owner event routes require a verified Firebase ID token and compare the event's
`ownerId` server-side. A guest QR token is stored only as a SHA-256 hash and maps
to exactly one event and owner. Guests receive upload-only authority. Signature,
reservation, finalization, delete, and ZIP operations resolve the event and do
not accept caller-selected ownership, folders, public IDs, quotas, or plans.

## Legacy migration and removal

Compatibility is isolated behind the reserved ID `legacy_<uid>`. It projects
legacy gallery fields from `users/{uid}` and treats old uploads without an
`eventId` as belonging only to that legacy event. New records never use this
shape.

`node backend/scripts/migrate-legacy-events.js` is dry-run by default and needs
an explicit `FIREBASE_SERVICE_ACCOUNT`. `--apply` creates missing deterministic
legacy event documents, adds only missing upload `eventId` fields, and sets a
default event. It never deletes source fields or records and is idempotent.
It must be tested against an emulator/export, backed up, reviewed, and only then
run separately with production approval. After every legacy record is migrated,
remove `legacyEventId`, `legacyEventFromUser`, and legacy query branches.

## Firestore security model

`frontend/firestore.rules` is a proposal and is not deployed in this phase.
Owners may read their account, owned events and event-bound uploads. All client
writes are denied because mutations use authenticated server routes. Guests have
no direct Firestore access. Invites, reservations, entitlements, checkout and
payment collections are server-only. Admin reads depend on the existing
server-maintained `isAdmin` field; no client can write it.

Before deployment, run rules emulator tests and migrate legacy uploads because
the proposed upload rule intentionally does not grant the old `userId`-only
records direct client access.
