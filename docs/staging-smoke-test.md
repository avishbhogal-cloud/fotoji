# Isolated staging smoke-test runbook

Use only staging Firebase, Cloudinary, PayFast sandbox, SMTP test, Analytics test, and generated public configuration. Record the deployed commit and sanitized configuration checklist. Phase 5A does not execute this external runbook.

1. Confirm backend health, Node 22 runtime, explicit staging environment, HTTPS public URLs, and exact CORS allow-list. Confirm missing required configuration prevents startup.
2. Confirm Firebase Auth account creation, verification/login/logout, and password reset use the staging frontend URL.
3. Create two events for one owner; reopen each dashboard independently and confirm event, plan, quota, expiry, and upload counts come from event records.
4. Run the Firestore rules suite. Manually confirm owners cannot read another account/event/upload and browser clients cannot read payments, checkouts, entitlements, invites, or reservations.
5. Create/rotate/revoke a QR invite. Confirm only the newest unexpired token uploads to its event and guests never receive direct Firestore access.
6. Upload one supported owner asset and one guest asset. Confirm Cloudinary folder namespace, reservation single-use finalization, event ownership, quota counters, and gallery real-time updates.
7. Attempt invalid type, oversize, expired/archive, quota, substituted public ID/folder/owner, and repeated-finalization cases; all must fail safely.
8. Delete an owned asset and reject guest/foreign deletion. Confirm the stored public ID alone is deleted.
9. Download a mixed-media ZIP as owner; reject unauthenticated, guest, and foreign-owner access and verify archive limits.
10. Call both cron paths with no authorization, query-string secret, and wrong bearer token (401), then the configured bearer token (200). Confirm no secret appears in logs.
11. Verify non-admin admin API access is rejected. As admin, verify multi-event event/upload/payment data loads through backend APIs, not direct protected Firestore reads.
12. Confirm account deletion is visibly disabled and returns `ACCOUNT_DELETION_DISABLED`; no data or Auth user changes.
13. Review application logs for controlled public errors and successful Cloudinary finalization. Reconcile Firestore event/upload/reservation counts with Cloudinary assets.

Rollback by restoring the prior artifact and environment set. If rules were separately approved and deployed, restore the recorded prior rules commit. If data migration was separately approved, follow `legacy-migration-runbook.md`; never improvise partial deletion.
