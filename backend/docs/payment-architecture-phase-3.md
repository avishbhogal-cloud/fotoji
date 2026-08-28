# Phase 3 payment architecture

## Plan catalogue

The backend `PLAN_CATALOGUE` is authoritative. Paid checkout accepts only the
canonical IDs `personal`, `event`, and `pro`. Prices, quotas, and the 30-day
active period are copied from that catalogue into each immutable checkout.

## Checkout data model

`checkouts/{checkoutId}` uses a 192-bit random ID. It stores the normalized
email, canonical plan, expected amount, quota, active period, event name,
merchant context, timestamps, state, and a SHA-256 status-capability hash. It
never stores a password or plaintext capability. Successful payments use the
same checkout ID for the deterministic `payments/{checkoutId}` record.

## State machine

`pending -> paid -> provisioning -> completed` is the successful path.
`pending -> cancelled` and `pending -> expired` are terminal. Failed
verification never provisions. Replayed valid notifications for a completed
checkout return success without changing the account, expiry, quota, or
payment record.

## PayFast verification sequence

1. Recreate and timing-safely compare the ITN signature.
2. Timing-safely compare the configured merchant ID.
3. Resolve the server-created checkout reference.
4. Reject terminal or expired checkout state.
5. Require `COMPLETE` payment status.
6. Compare the exact amount in cents with the checkout.
7. POST the notification fields to the configured PayFast validation URL and
   require `VALID`.
8. Provision through idempotent checkout and payment records.

## Account access and recovery

Paid checkout never asks for or persists a password. After verified payment,
the backend finds or creates the Firebase user without a password, activates
the server-owned plan, and sends a Firebase password setup/reset link. The
return page uses a separate 256-bit capability to poll coarse checkout state
and request another access email. Only the capability hash is stored.

## Required environment variables

- `PAYFAST_MERCHANT_ID`
- `PAYFAST_MERCHANT_KEY`
- `PAYFAST_PASSPHRASE`
- `PAYFAST_PROCESS_URL`
- `PAYFAST_VALIDATION_URL`
- `FRONTEND_PUBLIC_URL`
- `BACKEND_PUBLIC_URL`
- Existing Firebase and SMTP variables

## Production work still required

Configure the variables above in the existing hosting environment, register
matching PayFast return/cancel/notify URLs, confirm PayFast server-validation
network access, and deploy Firestore rules that deny client access to
`checkouts`, `payments`, and legacy `pending_payments`. None of these production
changes are performed in Phase 3.

If email delivery fails, the completed checkout remains recoverable through
the capability-protected return page. Cancelled and expired checkouts do not
provision. A provisioning failure returns an ITN server error so PayFast can
retry the idempotent process.
