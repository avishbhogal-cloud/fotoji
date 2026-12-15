# Market hosting deployment

The authoritative Firebase project must be confirmed by the owner. The repository currently contains a pre-existing protected `.firebaserc` pointing at `demo-fotoji`, while prior staging records refer to `fotoji-staging`; these are different project IDs. Do not deploy until `firebase projects:list` confirms the production project and the existing site IDs/domains.

## Inspect

```bash
npx firebase-tools projects:list
npx firebase-tools hosting:sites:list --project fotoji-staging
npx firebase-tools hosting:sites:get fotoji-staging --project fotoji-staging
```

## Create sites (only with explicit owner approval)

```bash
npx firebase-tools hosting:sites:create fotoji-india --project fotoji-staging
npx firebase-tools hosting:sites:create fotoji-south-africa --project fotoji-staging
npx firebase-tools target:apply hosting india fotoji-india --project fotoji-staging
npx firebase-tools target:apply hosting za fotoji-south-africa --project fotoji-staging
```

Do not attach or move custom domains until their existing mappings are recorded and a rollback window is agreed.

## Build and deploy India independently

```bash
cd "/Users/avishbhogal/Projects/fotoji/Events In Source Code"
git fetch origin && git checkout codex/fotoji-security-foundation
git pull --ff-only origin codex/fotoji-security-foundation
node scripts/build-market-site.js in
npx firebase-tools deploy --project fotoji-staging --only hosting:india
```

South Africa uses the same commands with `za` and `hosting:za`. The generated entry documents contain the market currency, canonical URL and legal-draft link before JavaScript runs. Shared application pages remain in the existing frontend tree and continue using the same Firebase/API configuration.

## Rollback

Record the deployment ID printed by Firebase. Rebuild the previous approved commit and redeploy the same target:

```bash
git checkout <previous-approved-commit> -- frontend scripts docs
node scripts/build-market-site.js in
npx firebase-tools deploy --project fotoji-staging --only hosting:india
```

Never use a different Firebase project, alter `.firebaserc`, change DNS, or move a custom domain as part of rollback.
