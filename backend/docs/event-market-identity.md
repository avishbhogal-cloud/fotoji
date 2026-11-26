# Event market identity

New event records store two server-derived fields:

- `market`: `za`, `in`, or `null` when no trusted market can be established.
- `environment`: `local`, `test`, `staging`, or `production`.

The backend derives `market` from the allow-listed `FOTOJI_MARKET` deployment
setting first, then from the configured `FRONTEND_PUBLIC_URL` host. Client
request bodies cannot set or change the field. Ordinary event updates do not
include `market` in their writable fields.

Legacy events without `market` remain usable and are returned with
`market: null` and `marketResolutionRequired: true`. Their guest links use the
trusted deployment `publicSiteUrl` fallback; the browser origin is not used as
a security-sensitive configuration source.

Before any backfill, export and review the unresolved event IDs. A future
backfill must classify records only from reliable evidence such as the original
deployment/checkout market, approved owner metadata, or an explicit owner/admin
resolution workflow. Do not infer South Africa merely because a record is old,
and do not run a backfill against production without separate approval.
