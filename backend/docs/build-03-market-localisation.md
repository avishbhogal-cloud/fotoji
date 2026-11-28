# Build 03 market localisation

The shared application now uses an allow-listed market catalogue for South Africa
(`za`) and India (`in`). Each catalogue entry contains country, currency, locale,
time zone, public domain, support address, payment gateway designation and legal
document path. No payment gateway is activated by this change.

## Resolution and event persistence

Production deployments may set `FOTOJI_MARKET` for a deployment-level default.
When that is absent, the API can resolve a market from the allow-listed FOTOJI
domain in the request `Origin`; otherwise it falls back to the trusted deployment
configuration. Arbitrary request-body market values are ignored. Event `market`
remains immutable after creation. Legacy events without a market remain usable and
are returned as unresolved; no backfill is performed.

Staging keeps its environment identity (`environment: staging`) and uses the
staging hosting URL for guest links, so staging events cannot generate commercial
production links. A future dual-domain production deployment should set
`FOTOJI_MARKET` per deployment or terminate each market domain at a trusted
market-aware edge route before enabling commercial event creation.

## Pricing and SEO

South Africa retains the existing configured ZAR package display. India exposes the
INR catalogue metadata but keeps paid packages marked “Available soon” until
Razorpay approval and commercial prices are supplied; no automatic conversion or
invented pricing is used. Frontend configuration applies market-specific canonical
URLs, descriptions and `noindex,nofollow` metadata in staging/local/test.

Still required before commercial launch: approved Indian prices, legal entity and
jurisdiction details, support contacts, production analytics IDs, domain-level
robots/sitemap files, and the final market-specific legal copy. No DNS or payment
configuration was changed.
