# Environment and deployment contract

Phase 5A defines an isolated configuration contract; it does not deploy anything.

## Runtime

The backend project root is `backend/`. It requires Node 22.x. From that directory run `npm ci`, then `npm start`. Vercel must use `backend/` as its project root so `vercel.json`, `package.json`, and `server.js` are resolved together. The checked-in Vercel cron paths are valid for Vercel's `CRON_SECRET` bearer-token mechanism.

## Backend configuration

Copy `.env.example` to an ignored local `.env`. `APP_ENV=local` permits local defaults and Application Default Credentials. `APP_ENV=staging` or `production` fails at startup unless every required integration value is explicitly set. Deployed public URLs must use HTTPS.

- `APP_ENV`: `local`, `staging`, or `production`.
- `FIREBASE_PROJECT_ID`, `FIREBASE_SERVICE_ACCOUNT`: target project and JSON service credential. Never commit the JSON value.
- `FRONTEND_PUBLIC_URL`, `BACKEND_PUBLIC_URL`: canonical production origins. For the shared FOTOJI production deployment set `FRONTEND_PUBLIC_URL=https://www.fotoji.co.za`; `www.fotoji.in` remains an allow-listed market domain, and market-specific guest/claim URLs are derived server-side from the persisted event market.
- `CORS_ALLOWED_ORIGINS`: comma-separated, exact origins. Old Events In origins have no implicit permission.
- `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `CLOUDINARY_FOLDER_NAMESPACE`: isolated media account and folder namespace.
- `PAYFAST_MERCHANT_ID`, `PAYFAST_MERCHANT_KEY`, `PAYFAST_PASSPHRASE`, `PAYFAST_PROCESS_URL`, `PAYFAST_VALIDATION_URL`: optional South African payment configuration; checkout returns 503 until configured.
- `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_PLAN_PRICES_JSON`: optional Indian payment configuration; checkout returns 503 until all are configured.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `CONTACT_RECIPIENT`: optional mail configuration; email-dependent operations fail safely or report unavailable.
- `CRON_SECRET`: strong random secret. Vercel sends it as `Authorization: Bearer <value>`.
- `GUEST_INVITE_TTL_HOURS`: invite lifetime; defaults to 720 locally.

## Frontend configuration

`app-config.js` contains non-secret local emulator defaults. For staging/production, the build environment supplies the `PUBLIC_*` variables consumed by `node frontend/scripts/generate-env-config.js`. The generated, ignored `frontend/env-config.js` is loaded before `app-config.js`. Firebase browser keys are public identifiers; service credentials and all integration secrets remain backend-only.

Required public values are `PUBLIC_APP_ENV`, `PUBLIC_API_BASE_URL`, `PUBLIC_SITE_URL`, and all `PUBLIC_FIREBASE_*` values shown in `frontend/env-config.example.js`. `PUBLIC_ANALYTICS_ID` is optional. Set `useFirebaseEmulators` only through local defaults; generated deployed configuration disables emulators.

## Rules and indexes

From `frontend/`, validate locally with `cd ../backend && npm run test:rules`. A future isolated deployment uses `firebase deploy --only firestore:rules,firestore:indexes --project <staging-project>`. Review the project argument and reconciliation results first. This command was not run in Phase 5A.

## Rollback

Configuration rollback means restoring the prior deployment artifact and its environment-variable set. Rules rollback requires deploying the previously recorded rules commit explicitly. Never point a staging artifact at production credentials as a shortcut.
