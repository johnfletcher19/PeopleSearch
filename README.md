# RentRemark

RentRemark is a working redesign of the existing PeopleSearch Firebase project around rental experiences. Residents can discover properties, rate a property and its landlord/leasing/maintenance services, and contribute a firsthand review. Only an approved contribution unlocks other residents' review text. Property metadata and anonymous rating aggregates are public.

The landlord workspace uses a separate private flow: an administrator verifies the landlord, an identified applicant grants consent for a specific application, and Stripe confirms the configured payment before the requesting landlord can read approved references for that case. Applicant access to their own references and disputes is free. A landlord cannot search a public tenant rating database or buy unrestricted access to people's records.

**This is a development implementation, not a deployed or legally cleared tenant-screening service.** The browser starts with production access disabled. No live credentials, payment price, or deployed backend is supplied. Follow [the launch runbook](docs/LAUNCH.md) before changing `productionReady`.

## Run locally

Use Node.js 22 and pnpm. Run commands from this repository root:

```sh
pnpm install
pnpm --dir functions install
pnpm test
pnpm build
pnpm dev
```

While `productionReady` is false, the root URL opens the interactive demonstration by default. You can also explicitly request it with `?demo=1`. Sample records are fictional and stay in the browser; they are not imported into Firebase. Local `?emulator=1` selects Firebase emulators instead.

For backend/rules integration tests, Java 17 is required by the pinned Firebase CLI 13 emulator:

```sh
pnpm test:rules
```

The ordinary test command runs the unit suites. Emulator integration tests are run separately. `test:rules` starts only a local Firestore emulator and runs the rules suite and actual Admin SDK workflow tests against `demo-` projects. It does not use the production Firebase project.

### Verified validation

The completed local runs passed **27 unit tests** and **11 Firestore emulator tests**, with no failures or skipped emulator checks. Coverage includes review access, consent and identity boundaries, disputes, payment revocation, and actual Stripe SDK signature verification. CI runs the unit/build job and a separate Node 22/Java 17 emulator job without production credentials. Live Firebase, App Check attestation, real Stripe settlement and outbound email delivery remain separate staging checks.

To exercise real email/password and callable behavior locally:

```sh
pnpm exec firebase emulators:start --project demo-rental-lens --only auth,firestore,functions
```

Open the preview with `?emulator=1` on `localhost` or `127.0.0.1`. The adapter requires this explicit local switch and does not fall back to production on failure. Use test identities and sample data. Stripe testing requires separate test-mode configuration described in the runbook.

## Where the behavior lives

| Path | Purpose |
| --- | --- |
| `src/firebase-service.js` | Browser Auth/profile/directory operations and private-data callable adapter |
| `src/firebase-config.js` | Existing Firebase web project configuration and disabled production switch |
| `functions/src/domain.js` | Validation and access policy boundaries |
| `functions/src/workflows.js` | Review moderation, consent, references, payments and disputes |
| `functions/src/index.js` | Functions v2 entry points, App Check and signed Stripe webhook |
| `firestore.rules` | Public property reads, own profile operations, deny all private direct access |
| `storage.rules` | Denies client storage access; evidence uploads are not enabled |
| `scripts/admin.mjs` | Guarded public property import and administrator-claim management |
| `tests/backend*.test.cjs`, `tests/firestore.test.cjs` | Policy, admin-tool, workflow and rules coverage |
| `docs/LAUNCH.md` | Configuration, deployment, operator workflows and remaining launch work |

Use `node scripts/admin.mjs help` for admin-tool usage. It defaults to a local demo project. Live changes require both an explicit project and `--production`, using operator-provided Application Default Credentials. No administrative credentials belong in the browser or repository.

## Deliberate limits

Submitted reviews and references wait for manual approval. Landlord verification and past-tenancy verification are operator tasks, not permissions granted by a signup role. References are authorized per application and are not automatically shared across different applications. Disputed references immediately disappear from landlord reads while remaining visible to the applicant. Public aggregates contain no review text or resident identity.

The included adverse-action endpoints produce stored written notices; delivery/notification, full-file export and source disclosures, jurisdiction-specific retention, document evidence handling, moderation staffing, and screening-provider/legal review still require launch work. The interface does not promise a complete certified background report.

Keep historical `reviews_re` data quarantined. Do not import unverified legacy reviews into `reviews`, `tenantReferences`, or `properties`; see the migration section of the runbook.
