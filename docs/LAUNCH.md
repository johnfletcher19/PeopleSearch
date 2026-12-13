# RentRemark launch runbook

This runbook describes operator actions that have **not** been performed by the implementation. Keep `runtimeConfig.productionReady` false until the deployed release is verified. Do not represent the private reference feature as a fully compliant screening product based on this code alone.

## 1. Select and prepare the environment

The existing web configuration identifies Firebase project `peoplesearch-7275b`. `.firebaserc` points to it; every command below also names its project explicitly. Use a separate staging Firebase project for the first cloud trial and replace the example project argument and browser configuration together. `demo-rental-lens` is reserved for local emulators, not a deployable cloud project.

Use Node 22 and pnpm, install dependencies in both the root and `functions/`, and run `pnpm test`, `pnpm test:rules` and `pnpm build`. CLI 13 is pinned for the available Java 17 emulator. Reassess runtime/tool versions before operating a later release.

Cloud deployment requires operator Firebase/Google Cloud access, a configured Firestore database, and the Blaze billing plan for Functions. Select database location deliberately and check the impact on the existing application. This code deploys Functions v2 in `us-central1`. [Firebase setup documentation](https://firebase.google.com/docs/functions/get-started)

In Firebase Authentication, enable Email/Password, configure verification/reset email templates, and authorize the actual hosting/custom domain under Authentication settings. Test the verification link and password reset from that domain. Use the Auth emulator for local development; do not authorize arbitrary development domains on the live project. [Firebase Authentication troubleshooting](https://firebase.google.com/docs/auth/faq-and-troubleshooting)

## 2. Understand the deployed access boundary

| Data | Browser access |
| --- | --- |
| `properties` | Public metadata and aggregate ratings; no direct client writes |
| `users/{currentUid}` | Own profile read/create; display name and UI role updates only |
| Other users or user lists | Denied |
| `reviews` including published review text | Callable only; other residents need an approved contribution |
| `tenantReferences`, applications, consent and notices | Private callables bound to the current applicant or authorized landlord |
| Grants, landlord/tenancy verifications, payments, disputes, audit data | Server-only |
| Legacy `reviews_re` and all other collections | Denied by default |
| Storage files | Client access denied; no evidence upload workflow is enabled |

Signup's `role` value changes the interface; it does not verify a landlord. Payment and approved contribution flags sent by a browser are ignored. Production callables enforce Firebase App Check in addition to Auth. Admin SDK tools bypass Firestore rules and must be restricted to trusted operators.

## 3. Configure App Check and the browser

Register the Firebase web app with the reCAPTCHA Enterprise App Check provider and set `runtimeConfig.recaptchaEnterpriseSiteKey` in `src/firebase-config.js` to its public site key. The adapter initializes `ReCaptchaEnterpriseProvider` before production callable use. Restrict the provider to the hosting/custom domains. Verify the provider token in staging before changing `productionReady` to true. Debug tokens belong only in local/staging setup, never in a deployed production build. [Firebase App Check enforcement](https://firebase.google.com/docs/app-check/cloud-functions)

The Firebase web configuration and App Check site key are public identifiers. A service-account key, Stripe secret key or webhook signing secret is not a web configuration field. Do not place those secrets in HTML, browser storage, source control, or the public `dist` folder.

## 4. Configure Stripe in test mode first

Create a **one-time** Stripe price for the actual screening product in the intended currency. The amount is a business decision; the implementation has no hard-coded price. Recurring prices and free prices are rejected. The displayed amount comes from the server retrieving that configured price.

Create `functions/.env.peoplesearch-7275b` locally, replacing placeholders with real configuration values:

```dotenv
PUBLIC_APP_URL=https://YOUR-ACTUAL-HOSTING-DOMAIN/
STRIPE_PRICE_ID=price_YOUR_TEST_MODE_PRICE
STRIPE_LIVE_MODE=false
REPORTING_COMPANY_NAME=YOUR_REPORTING_BUSINESS_NAME
REPORTING_COMPANY_ADDRESS=YOUR_REAL_CONTACT_ADDRESS
REPORTING_COMPANY_PHONE=YOUR_REAL_CONTACT_PHONE
```

`PUBLIC_APP_URL` controls Checkout return URLs and must be HTTPS in the cloud. Reporting-company contact fields are required by `recordAdverseAction`; configure the actual accountable provider, not placeholder data. The API key, price, event and settlement must all match `STRIPE_LIVE_MODE`. Use Firebase parameter configuration, not the deprecated `functions.config()` mechanism. [Firebase environment configuration](https://firebase.google.com/docs/functions/config-env)

Set secrets using interactive prompts, so they do not enter shell history:

```sh
pnpm exec firebase functions:secrets:set STRIPE_SECRET_KEY --project peoplesearch-7275b
pnpm exec firebase functions:secrets:set STRIPE_WEBHOOK_SECRET --project peoplesearch-7275b
```

Use the test Stripe account key for the initial release. Obtain the endpoint's signing secret from Stripe Workbench after registering the endpoint URL; if the webhook function must first be deployed with an initial secret, replace it with the actual endpoint secret and redeploy the webhook before testing. Secrets are bound only to the Functions that use them. Secret changes require redeploying those Functions to use the new version.

For local Functions emulation, use `functions/.env.local` for test parameters and an ignored `functions/.secret.local` for test-only secret values. Set both secret names locally to prevent the emulator attempting to fetch cloud secrets. A Stripe CLI forwarding secret differs from the hosted endpoint secret.

Register the deployed `stripeWebhook` URL printed by the Firebase CLI. In this project it is normally:

```text
https://us-central1-peoplesearch-7275b.cloudfunctions.net/stripeWebhook
```

Subscribe the endpoint to:

```text
checkout.session.completed
checkout.session.async_payment_succeeded
charge.refunded
charge.dispute.created
charge.dispute.closed
refund.created
refund.updated
```

The webhook verifies Stripe's signature against the original request bytes, retrieves current Checkout state, and validates application, landlord, price, quantity, amount, currency and mode. Redirecting to a success URL does not unlock access. Events are deduplicated; refunds and disputes revoke access. Keep the endpoint secret associated with the exact test/live destination. [Stripe webhook signature and delivery guidance](https://docs.stripe.com/events/manage-webhook-endpoints)

Do not enable live payments until the screening feature, agreements, pricing, refunds and operations have been approved for the launch jurisdiction. To switch later, configure the live key, live one-time price, live endpoint signing secret and `STRIPE_LIVE_MODE=true` together, redeploy and verify a controlled transaction. Existing test-mode paid cases must not be treated as live paid access.

## 5. Deploy the protected backend before enabling the browser

The following commands change cloud resources; an operator must intentionally run them. None were executed while creating this deliverable.

```sh
pnpm exec firebase login
pnpm exec firebase deploy --project peoplesearch-7275b --only firestore:rules,firestore:indexes,storage
pnpm exec firebase deploy --project peoplesearch-7275b --only functions:rental-lens
```

Wait for all indexes in `firestore.indexes.json` to finish building. Check that the correct Node 22 runtime, region and Functions codebase were deployed. If Firebase asks to delete unrelated existing Functions, stop and review project/codebase ownership before accepting. Inspect deployment diagnostics and test callables from the intended domain before publishing a browser with production enabled.

Import approved public property metadata, set up a trusted administrator, and exercise the flows in section 8. After validation, set the production switch in `src/firebase-config.js`, build and deploy Hosting:

```sh
pnpm build
pnpm exec firebase deploy --project peoplesearch-7275b --only hosting
```

Do not restore the old public collection rules to work around a failed callable. Resolve the underlying configuration or deployment error while private access remains denied.

## 6. Add public properties with the guarded admin tool

The importer accepts one object or up to 100 objects in a JSON array. It rejects tenant data, review content and supplied aggregates. For a new property it initializes zero approved reviews and null ratings; updating metadata preserves existing aggregates.

Example `public-properties.json`:

```json
[
  {
    "id": "example-building",
    "name": "Example Building",
    "address": "100 Example Avenue",
    "city": "Example City",
    "state": "NY",
    "zip": "10001",
    "neighborhood": "Central",
    "description": "Operator-verified property description.",
    "amenities": ["Laundry", "Elevator"],
    "landlord": "Example Property Management",
    "leasing": "Example Leasing Office",
    "maintenance": "Example Maintenance Team",
    "propertyType": "Apartments"
  }
]
```

Optional fields include a public HTTPS `image`, `units`, `minRent` and `maxRent`. Do not enter private staff contact information, personal tenant details, review excerpts, evidence documents or unverified accusations. The property collection is public.

Local emulator import:

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/admin.mjs properties --file public-properties.json
```

For a live import, use operator-managed Application Default Credentials with the necessary project privileges. Set up those credentials outside this repository; do not copy a key into the project. Unset emulator environment variables first. The tool requires both the project and the explicit production flag:

```sh
node scripts/admin.mjs properties --file public-properties.json --project peoplesearch-7275b --production
```

## 7. Establish and use an administrator

Create the operator's ordinary Firebase Auth account, verify its email, and obtain its UID from the Firebase console. On a trusted operator workstation with the required ADC privileges:

```sh
node scripts/admin.mjs set-admin --uid OPERATOR_AUTH_UID --project peoplesearch-7275b --production
```

The tool preserves other custom claims and sets `admin: true` through Firebase Admin Auth. It never trusts a browser profile role. For a local Auth emulator, set `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099` and omit live flags. To remove a claim, add `--remove`; the tool also revokes refresh tokens. Already issued ID tokens can remain usable until expiration, so emergency suspension requires the operator's incident process.

The implementation includes admin callables rather than a dedicated admin console. A verified admin can use the Firebase client SDK from the signed-in app. The following DevTools setup uses the app's already initialized Auth and App Check state:

```js
const { getApps } = await import('https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js');
const { getAuth } = await import('https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js');
const { getFunctions, httpsCallable } = await import('https://www.gstatic.com/firebasejs/11.6.0/firebase-functions.js');
const app = getApps().find(a => a.options.projectId === 'peoplesearch-7275b');
await getAuth(app).currentUser.getIdToken(true);
const run = async (name, data = {}) => (await httpsCallable(getFunctions(app, 'us-central1'), name)(data)).data;
```

Confirm the signed-in account is the intended operator before invoking mutations. For emulator operations use the initialized demo app and its project ID. Refreshing the ID token after setting a claim is required.

Review pending content and approve or reject only after checking firsthand experience, source evidence, privacy and content policy:

```js
await run('listModerationQueue');
await run('moderateReview', { reviewId: 'REVIEW_ID', decision: 'approve', reason: 'Firsthand experience and content reviewed.' });
await run('moderateReview', { reviewId: 'REVIEW_ID', decision: 'reject', reason: 'Specific reason communicated to the author.' });
await run('moderateReview', { reviewId: 'REVIEW_ID', decision: 'unpublish', reason: 'Review removed following investigation.' });
```

Approval updates public aggregates and the contributor's access grant atomically. Removing their last approved review revokes access. Never approve a review solely because its rating is positive or negative.

Verify a landlord's identity and legitimate business/property relationship using evidence held in an approved secure case system. Record an evidence identifier and concise result, not a pasted identity document:

```js
await run('verifyLandlord', { uid: 'LANDLORD_UID', verified: true, evidenceNote: 'Case VER-123: identity and management authority verified.' });
// Use verified: false to revoke the verification. Verified records expire after one year.
```

Creating an application requires verified landlord authority and a housing-purpose certification. Only the matching verified applicant can first grant consent; that grant then binds to the applicant UID. Consent is per case, revocable and limited to the request's 30-day lifetime. No outbound applicant email invitation is implemented: give the applicant the site's normal sign-in instructions through the established application process, without exposing their data publicly.

Before a **past** landlord can submit a reference, independently verify their relationship with this applicant and authorize the exact case/tenancy dates. Being the prospective landlord does not itself establish authority to write a past-tenancy reference:

```js
await run('authorizeReference', {
  applicationId: 'APPLICATION_ID', authorUid: 'PAST_LANDLORD_UID',
  propertyAddress: '12 Previous Rental Road', tenancyStart: '2024-01', tenancyEnd: '2025-12',
  evidenceNote: 'Case REF-456: source relationship and applicant tenancy documents verified.'
});
await run('moderateTenantReference', { referenceId: 'REFERENCE_ID', approved: true, reason: 'Documented tenancy and source facts reviewed.' });
```

The source account must also have current landlord verification. References are private and approved separately from public property reviews. The product conservatively excludes tenancies ending more than seven years ago; that simple cutoff does not substitute for jurisdiction-specific reporting restrictions.

Applicants can open disputes for free. The reference is immediately withheld from paid landlord reads, and an investigation record has a 30-day target. Operators must monitor the queue, investigate, retain supporting evidence, and provide the required result and recipient corrections through an approved delivery process:

```js
await run('resolveDispute', { disputeId: 'DISPUTE_ID', resolution: 'remove', notice: 'Written investigation result explaining the removal.' });
// Other resolutions: uphold, or correct with a complete correction object matching reference input.
```

The written result is visible in the applicant's own-reference view. This implementation has no scheduled overdue-dispute monitor or outbound delivery provider. Do not leave the queue unattended.

`recordAdverseAction({applicationId, decision})` supports `declined`, `higher_deposit`, `higher_rent`, or `cosigner` and creates a notice containing the configured reporting-company contacts, dispute rights and 60-day free-report right. `listOwnNotices()` returns applicant notices. These endpoints do not prove that the notice was delivered or that the landlord's decision was lawful. Integrate and test delivery, export and retention before operating screening decisions.

## 8. Verify the deployed release with separate test accounts

1. Public visitors can read directory metadata and aggregates, but raw review text and every tenant record are denied through direct Firestore access.
2. An unverified email cannot submit a review or approve applicant consent. A pending review does not unlock other reviews. Approval unlocks access; unpublishing the final approved review removes it.
3. A signup role, injected `paid` flag or injected `approvedCount` cannot grant privileged access. An unverified landlord cannot create an application.
4. A different email/UID cannot approve someone else's consent or view their bound cases. The applicant can see their own reference and dispute it without paying or contributing a public review.
5. A case has no landlord history access before consent and settled Stripe payment. A browser success redirect grants nothing. Test wrong amount/price/mode, duplicate events and missing/invalid webhook signatures.
6. A reference source without operator tenancy authorization is rejected. Pending, disputed, removed and stale references do not appear in the paid report.
7. Revoked/expired consent, revoked landlord verification, a refund/dispute and request expiry close landlord access. A late completion event must not restore revoked payment access.
8. Test verification/reset emails, App Check from the hosting domain, source disclosures, the actual configured price, adverse-action delivery, free-file requests and the staffed dispute process.

Automated emulator tests cover the policy boundaries and real Firestore transactions. Live Firebase, provider attestation, real Stripe settlement, email delivery and jurisdiction-specific operating processes require separate staging validation. Record the date and evidence of that validation; do not replace it with the browser's production switch.

## 9. Quarantine legacy data and retire the old pages

Before changing production access, inventory and back up the current site's collections, rules, Hosting routes and Functions using the operator's approved process. This runbook does not authorize deletion. The new rules intentionally deny direct reads of legacy `reviews_re` and user listings, so the old search pages will stop working under them.

Do not import old ratings as verified contributions, screening references or public property data. Existing review text may include tenant names and unverified allegations. Keep it in a restricted archive with an approved retention/disposal process while the operator determines permitted treatment. The new application does not read it and supplies no migration that silently republishes it.

The own-profile rule preserves reads of legacy `users/{uid}` data, but legacy role or paid/contributed fields grant no authority. Review which old pages are still published and remove public links or retire their deployment after preserving necessary backups. Publish only the generated `dist/` directory, not the source root or archived credentials.

## 10. Complete the screening operating model before commercial launch

Selling applicant reputation or rental-history information for housing decisions can make this platform a consumer reporting agency under the FCRA. Previous-landlord information and reference services can be covered. A paywall, consent checkbox or private label alone does not resolve that classification. [FTC guidance for screening companies](https://www.ftc.gov/business-guidance/resources/what-tenant-background-screening-companies-need-know-about-fair-credit-reporting-act)

Decide with qualified counsel or an established screening-provider partner which entity supplies reports, verifies permissible purpose and sources, handles full-file/source disclosures and corrections, delivers notices, and applies state/local reporting and screening restrictions. Implement and staff those decisions before selling access. The current code supplies boundaries and workflows, not a legal clearance or a complete reporting operation. Landlord decisions using reports can require adverse-action notices even when a report is only part of the reason. [FTC guidance for landlords](https://www.ftc.gov/business-guidance/resources/using-consumer-reports-what-landlords-need-know)

Document privacy/security ownership, retention and secure deletion, applicant identity recovery, sensitive evidence storage, complaint/escalation handling, moderation and appeal rules, correction delivery, and incident response. The current browser lists have bounded results rather than a complete portable FCRA file export. No court/credit/criminal record integration, automated risk score, background-report certification or public tenant rating directory is implemented.
