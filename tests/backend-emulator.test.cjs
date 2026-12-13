"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
const { createWorkflows } = require("../functions/src/workflows");
const enabled = !!process.env.FIRESTORE_EMULATOR_HOST;
const NOW = Date.UTC(2026, 11, 12);
const identity = (uid, email, admin = false) => ({ uid, token: { email, email_verified: true, admin } });
const tenant = identity("resident", "resident@example.com");
const landlord = identity("landlord", "landlord@example.com");
const source = identity("past-landlord", "past@example.com");
const admin = identity("admin", "admin@example.com", true);
const call = (auth, data = {}) => ({ auth, data });
const rejects = (promise, code) => assert.rejects(promise, (error) => error.code === code);

test("real Firestore workflow: moderation, identity, consent, settlement, disputes, refunds and expiry", { skip: !enabled && "Requires local Firestore emulator; does not connect to production." }, async (t) => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(127\.0\.0\.1|localhost):\d+$/);
  const functionsRequire = createRequire(path.join(__dirname, "../functions/package.json"));
  const { initializeApp, deleteApp } = functionsRequire("firebase-admin/app");
  const { getFirestore } = functionsRequire("firebase-admin/firestore");
  const app = initializeApp({ projectId: "demo-rental-lens-workflows" }, `workflow-test-${Date.now()}`), db = getFirestore(app);
  let clock = NOW, createdSession, currentSession, checkoutPayload;
  const price = { id: "price_configured", active: true, recurring: null, unit_amount: 2300, currency: "usd", livemode: false };
  const fakeStripe = {
    prices: { retrieve: async () => price },
    checkout: { sessions: {
      create: async (payload, options) => {
        checkoutPayload = payload; assert.ok(options.idempotencyKey);
        createdSession = { id: "cs_settled", url: "https://checkout.stripe.com/test-session", status: "open" };
        return createdSession;
      },
      retrieve: async () => currentSession || createdSession,
    } },
  };
  const { handlers: api, processStripeEvent } = createWorkflows({ db, stripeFactory: () => fakeStripe, now: () => clock, config: { priceId: () => price.id, appUrl: () => "https://rentals.example.com", liveMode: () => false, reportingCompany: () => ({ name: "Example Reporting", address: "1 Test Street", phone: "555-0100" }) } });
  let reviewId, applicationId, referenceId, disputeId;
  try {
    const collections = await db.listCollections();
    await Promise.all(collections.map((collection) => db.recursiveDelete(collection)));
    await db.doc("properties/building").set({ name: "Building", reviewCount: 0 });

    await t.test("pending reviews do not unlock; moderation updates aggregates and grant together", async () => {
      const result = await api.submitReview(call(tenant, { propertyId: "building", headline: "A clear resident experience", positives: "The common areas were cleaned every week.", improvements: "Maintenance updates could arrive a little sooner.", overallRating: 4, ratings: { landlord: 4, maintenance: 3 }, relationshipConfirmed: true, tenancyStart: "2024-01", tenancyEnd: "2026-10", status: "published", authorUid: "forged" }));
      reviewId = result.id; assert.equal(result.status, "pending");
      assert.deepEqual(await api.getReviewAccess(call(tenant)), { canRead: false, approvedCount: 0 });
      await rejects(api.getPropertyReviews(call(tenant, { propertyId: "building" })), "permission-denied");
      await rejects(api.moderateReview(call(tenant, { reviewId, decision: "approve" })), "permission-denied");
      await api.moderateReview(call(admin, { reviewId, decision: "approve" }));
      assert.deepEqual(await api.getReviewAccess(call(tenant)), { canRead: true, approvedCount: 1 });
      const reviews = await api.getPropertyReviews(call(tenant, { propertyId: "building" }));
      assert.equal(reviews.reviews.length, 1); assert.equal(reviews.reviews[0].authorUid, undefined);
      assert.equal((await db.doc("properties/building").get()).data().reviewCount, 1);
      // Repeated approval is idempotent; a removal revokes the final contributing grant.
      await api.moderateReview(call(admin, { reviewId, decision: "approve" }));
      assert.equal((await api.getReviewAccess(call(tenant))).approvedCount, 1);
      await api.moderateReview(call(admin, { reviewId, decision: "unpublish", reason: "Resident requested a review correction." }));
      assert.equal((await api.getReviewAccess(call(tenant))).canRead, false);
      assert.equal((await db.doc("properties/building").get()).data().reviewCount, 0);
      await api.moderateReview(call(admin, { reviewId, decision: "approve" }));
    });

    await t.test("self-selected roles do not verify landlords, and consent binds the matching verified applicant", async () => {
      await db.doc("users/landlord").set({ role: "landlord", paid: true });
      await rejects(api.createApplication(call(landlord, { applicantEmail: tenant.token.email, propertyAddress: "100 Future Rental Avenue", purposeConfirmed: true })), "permission-denied");
      await api.verifyLandlord(call(admin, { uid: landlord.uid, verified: true, evidenceNote: "Operator verified ownership and business identity." }));
      await api.verifyLandlord(call(admin, { uid: source.uid, verified: true, evidenceNote: "Operator verified previous management relationship." }));
      const result = await api.createApplication(call(landlord, { applicantEmail: tenant.token.email, propertyAddress: "100 Future Rental Avenue", purposeConfirmed: true }));
      applicationId = result.id; assert.equal(result.status, "awaiting_consent");
      await rejects(api.grantConsent(call(source, { applicationId, approved: true })), "permission-denied");
      await rejects(api.grantConsent(call({ ...tenant, token: { ...tenant.token, email_verified: false } }, { applicationId, approved: true })), "failed-precondition");
      await rejects(api.createCheckoutSession(call(landlord, { applicationId })), "failed-precondition");
      assert.equal((await api.grantConsent(call(tenant, { applicationId, approved: true }))).status, "awaiting_payment");
      const recycledEmail = identity("another-account", tenant.token.email);
      assert.equal((await api.listApplications(call(recycledEmail))).applications.length, 0);
      await rejects(api.grantConsent(call(recycledEmail, { applicationId, approved: true })), "permission-denied");
      const renamedTenant = { ...tenant, token: { ...tenant.token, email: "new-resident@example.com" } };
      assert.equal((await api.listApplications(call(renamedTenant))).applications.length, 1);
      await api.grantConsent(call(renamedTenant, { applicationId, approved: true }));
    });

    await t.test("references need separately verified tenancy; applicants read and dispute them free", async () => {
      const data = { applicationId, tenancyStart: "2024-01", tenancyEnd: "2025-12", rentPayment: "on_time", propertyCare: "ordinary_wear", communication: "responsive", summary: "The documented tenancy ended with no outstanding balance.", relationshipConfirmed: true };
      await rejects(api.submitTenantReference(call(source, data)), "permission-denied");
      await api.authorizeReference(call(admin, { applicationId, authorUid: source.uid, propertyAddress: "12 Previous Rental Road", tenancyStart: data.tenancyStart, tenancyEnd: data.tenancyEnd, evidenceNote: "Operator checked tenancy documents against applicant identity." }));
      const result = await api.submitTenantReference(call(source, data)); referenceId = result.id;
      assert.equal(result.status, "pending");
      assert.equal((await api.listOwnReferences(call(tenant))).references[0].authorEmail, source.token.email);
      assert.equal((await api.listOwnReferences(call(source))).references.length, 0);
      await api.moderateTenantReference(call(admin, { referenceId, approved: true, reason: "Source evidence was reviewed and is complete." }));
      await rejects(api.getTenantHistory(call(landlord, { applicationId })), "failed-precondition");
    });

    await t.test("browser return URLs do not grant access; only exact verified Stripe settlement does", async () => {
      const result = await api.createCheckoutSession(call(landlord, { applicationId })); assert.match(result.url, /^https:\/\/checkout\.stripe\.com/);
      assert.equal(checkoutPayload.line_items[0].price, price.id); assert.equal(checkoutPayload.client_reference_id, applicationId);
      assert.equal(checkoutPayload.metadata.applicantEmail, undefined);
      await rejects(api.getTenantHistory(call(landlord, { applicationId, paid: true, contributed: true })), "failed-precondition");
      currentSession = { ...createdSession, mode: "payment", status: "complete", payment_status: "paid", livemode: false, client_reference_id: applicationId, metadata: { applicationId, landlordUid: landlord.uid }, amount_total: 1, currency: "usd", line_items: { data: [{ price: { id: price.id }, quantity: 1 }], has_more: false }, payment_intent: { id: "pi_reference", latest_charge: { id: "ch_reference", refunded: false, amount_refunded: 0, disputed: false } } };
      const event = { id: "evt_paid", type: "checkout.session.completed", livemode: false, data: { object: { id: createdSession.id } } };
      await rejects(processStripeEvent(event), "permission-denied");
      currentSession.amount_total = price.unit_amount;
      await processStripeEvent(event);
      assert.equal((await processStripeEvent(event)).duplicate, true);
      assert.equal((await api.getTenantHistory(call(landlord, { applicationId }))).references.length, 1);
      await rejects(api.getTenantHistory(call(source, { applicationId })), "permission-denied");
    });

    await t.test("disputes suppress landlord visibility immediately and retain applicant access", async () => {
      const result = await api.createDispute(call(tenant, { referenceId, reason: "The reference dates need to be checked against my lease." })); disputeId = result.id;
      assert.equal((await api.getTenantHistory(call(landlord, { applicationId }))).references.length, 0);
      assert.equal((await api.listOwnReferences(call(tenant))).references[0].disputed, true);
      await rejects(api.resolveDispute(call(landlord, { disputeId, resolution: "uphold", notice: "Unauthorized attempt to close the investigation." })), "permission-denied");
      await api.resolveDispute(call(admin, { disputeId, resolution: "uphold", notice: "The investigation compared the signed lease and confirmed the reported dates." }));
      assert.equal((await api.getTenantHistory(call(landlord, { applicationId }))).references.length, 1);
      assert.match((await api.listOwnReferences(call(tenant))).references[0].disputeResolution, /investigation/);
    });

    await t.test("consent revocation, refunds, verification revocation and expiry close access", async () => {
      await api.grantConsent(call(tenant, { applicationId, approved: false }));
      await rejects(api.getTenantHistory(call(landlord, { applicationId })), "failed-precondition");
      await api.grantConsent(call(tenant, { applicationId, approved: true }));
      await api.verifyLandlord(call(admin, { uid: landlord.uid, verified: false, evidenceNote: "Operator revoked an account pending reverification." }));
      await rejects(api.getTenantHistory(call(landlord, { applicationId })), "permission-denied");
      await api.verifyLandlord(call(admin, { uid: landlord.uid, verified: true, evidenceNote: "Operator completed reverification of this account." }));
      await processStripeEvent({ id: "evt_refund", type: "charge.refunded", livemode: false, data: { object: { id: "ch_reference", payment_intent: "pi_reference", refunded: true } } });
      await rejects(api.getTenantHistory(call(landlord, { applicationId })), "failed-precondition");
      // A late duplicate/completion can never restore a revoked grant.
      await processStripeEvent({ id: "evt_paid_late", type: "checkout.session.completed", livemode: false, data: { object: { id: createdSession.id } } });
      assert.equal((await db.doc(`applications/${applicationId}`).get()).data().paymentStatus, "revoked");
      clock += 31 * 86_400_000;
      assert.equal((await api.listApplications(call(tenant))).applications[0].status, "expired");
      await rejects(api.grantConsent(call(tenant, { applicationId, approved: true })), "failed-precondition");
      assert.ok((await db.collection("auditLog").get()).size > 10);
    });
  } finally {
    const collections = await db.listCollections(); await Promise.all(collections.map((collection) => db.recursiveDelete(collection)));
    await db.terminate(); await deleteApp(app);
  }
});
