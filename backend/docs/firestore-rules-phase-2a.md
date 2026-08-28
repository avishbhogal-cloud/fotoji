# Phase 2A Firestore rules requirements

Phase 2A does not deploy or modify production Firestore rules. Before launch, the
rules must enforce the following access model.

## Server-only collections

Client SDK access must be denied for these collections. They are accessed only
through Firebase Admin SDK backend routes:

- `guest_upload_invites/{tokenHash}`: deny all client reads and writes.
- `pending_uploads/{reservationId}`: deny all client reads and writes.
- `payments/{paymentId}` and `pending_payments/{paymentId}`: deny all client
  reads and writes, including authenticated users.

## Users

- An authenticated user may read only `users/{request.auth.uid}`.
- Client updates must allow only the explicit owner-editable fields needed by
  the UI, currently `event_name`.
- Clients must never write `isAdmin`, `plan`, `photos_limit`, `expiresAt`,
  `archived`, `pending_upload_count`, or lifecycle/audit fields.
- User creation, plan changes, quota changes, and admin changes must be
  server-only.

## Uploads

- An authenticated owner may read uploads whose `userId` equals
  `request.auth.uid`.
- Direct client creation, update, and deletion must be denied. Upload records
  are finalized or deleted only by authenticated backend routes.
- Guests receive no Firestore credentials and must have no direct Firestore
  access.
- Admin reads should move behind authenticated backend APIs, or rules must use
  server-managed custom claims; a client-writable `isAdmin` field must never be
  an authorization source.

## Required test cases

Rules emulator tests must verify owner isolation, guest denial, immutable
security fields, server-only invite/reservation/payment collections, and denial
of direct upload creation/deletion.
