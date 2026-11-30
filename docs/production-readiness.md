# FOTOJI production readiness

This runbook prepares the shared FOTOJI application for isolated production deployment. It does not deploy, change DNS, activate payments, or modify legacy Events In resources.

## Required production resources

- Firebase project dedicated to FOTOJI production, separate from `fotoji-staging`.
- Vercel project dedicated to the FOTOJI API, with `backend/` as its root.
- Cloudinary credentials and a production-only `CLOUDINARY_FOLDER_NAMESPACE` (for example `fotoji-production`).
- Production Firebase service-account JSON stored only as a Vercel secret.
- SMTP account dedicated to FOTOJI production.

The two public domains use the same codebase. The backend resolves event market from the trusted request origin and persists the server-derived market on event creation; clients cannot change it through ordinary event edits.

## Environment variables

Production requires the existing mandatory variables in `docs/environment-and-deployment.md`, including PayFast and SMTP. Add `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, and a server-managed `RAZORPAY_PLAN_PRICES_JSON` catalogue only after Razorpay approval. Their absence must leave India paid checkout disabled; never use placeholder values.

Use production-only values for `FIREBASE_PROJECT_ID`, `FIREBASE_SERVICE_ACCOUNT`, `FRONTEND_PUBLIC_URL`, `BACKEND_PUBLIC_URL`, `CORS_ALLOWED_ORIGINS`, Cloudinary variables, `CRON_SECRET`, PayFast, SMTP, and Razorpay. Verify no staging or Events In origin appears in the production CORS allow-list.

## Deployment order

1. Create/verify the isolated Firebase and Vercel projects and secrets.
2. Deploy Firestore rules and indexes; wait for index readiness.
3. Deploy the backend and verify `/api/health` and market-specific authorization.
4. Deploy Firebase Hosting to the production Firebase project.
5. Configure DNS only after smoke tests pass, then verify both canonical domains, robots metadata and sitemap URLs.
6. Enable PayFast production callbacks after merchant approval. Keep Razorpay disabled until credentials, webhook endpoint and signature test evidence are approved.

## Scheduled jobs and recovery

Vercel Hobby-compatible daily cron invokes `send-reminders`, `process-expired`, and `process-registry-reservations`. Every request must carry `Authorization: Bearer $CRON_SECRET`; reservation expiry is therefore released during the next daily cleanup window. Firestore is the system of record; enable Firebase scheduled backups/export according to the approved retention policy before launch and record a restore drill. Roll back by restoring the prior Vercel/Firebase deployment artifact and its matching environment-variable set.

## Commercial boundaries

South African checkout remains PayFast-backed. India paid checkout and monetary gift contributions remain disabled until provider approval, credentials, webhook validation, reconciliation, recipient settlement and legal wording are complete. No commercial prices are invented by this runbook.
