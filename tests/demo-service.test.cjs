const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../src/demo-service.js"), "utf8");
const modulePromise = import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
const timestamp = Date.parse("2026-12-12T12:00:00Z");
function memoryStorage() {
  const data = new Map();
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), data };
}
const validReview = { propertyId: "juniper-house", headline: "Fictional review for the preview", positives: "This is a sufficiently detailed fictional positive experience.", improvements: "This is a sufficiently detailed fictional improvement request.", overallRating: 4, ratings: { landlord: 4, leasing: 3, maintenance: 5 }, tenancyStart: "2025-01", tenancyEnd: "2026-06", currentResident: false, relationshipConfirmed: true };

test("preview review access requires a session and explicit approval, persists locally, and never saves passwords", async () => {
  const { createService } = await modulePromise, storage = memoryStorage();
  const service = await createService({ storage, now: () => timestamp });
  assert.equal((await service.listProperties()).length, 6);
  assert.deepEqual((await service.getReviewAccess()).canRead, false);
  await assert.rejects(service.getPropertyReviews({ propertyId: "juniper-house" }), /Sign in/);
  await service.signUp({ name: "Preview Tester", email: "tester@example.test", role: "tenant", password: "never-save-this" });
  await assert.rejects(service.getPropertyReviews({ propertyId: "juniper-house" }), /Submit/);
  assert.equal((await service.submitReview(validReview)).status, "pending");
  assert.equal((await service.getReviewAccess()).canRead, false);
  await assert.rejects(service.submitReview(validReview), /already submitted/);
  await service.approveLatestReview();
  assert.equal((await service.getReviewAccess()).canRead, true);
  const { reviews } = await service.getPropertyReviews({ propertyId: "juniper-house", sort: "highest" });
  assert.equal(reviews.length, 11);
  assert.equal(reviews[0].overallRating, 5);
  assert.ok(reviews.every((review) => !Object.hasOwn(review, "authorUid") && review.demo));
  assert.ok(reviews.every((review) => !Object.hasOwn(review, "tenancyStart") && !Object.hasOwn(review, "tenancyEnd") && !Object.hasOwn(review, "moderationReason")));
  assert.equal((await service.listOwnReviews()).reviews[0].tenancyStart, "2025-01");
  for (const property of await service.listProperties()) {
    const published = (await service.getPropertyReviews({ propertyId: property.id })).reviews;
    const mean = (values) => Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 10) / 10;
    assert.equal(property.reviewCount, published.length);
    assert.equal(property.overallRating, mean(published.map((review) => review.overallRating)));
    for (const category of ["landlord", "leasing", "maintenance"]) {
      const values = published.map((review) => review.ratings[category]).filter((value) => value != null);
      assert.ok(values.every(Number.isInteger));
      assert.equal(property.ratings[category], mean(values));
    }
  }
  const restored = await createService({ storage, now: () => timestamp });
  assert.equal((await restored.getReviewAccess()).canRead, true);
  const saved = storage.getItem("rentremark_demo_v1");
  assert.ok(!saved.includes("never-save-this"));
  await restored.signOut();
  assert.equal((await restored.getReviewAccess()).canRead, false);
  assert.equal((await restored.listProperties()).find((property) => property.id === "juniper-house").reviewCount, 11);
});

test("landlord report access requires owner, current applicant consent, and simulated settlement", async () => {
  const { createService } = await modulePromise, service = await createService({ storage: memoryStorage(), now: () => timestamp });
  await service.signIn({ email: "landlord@example.test" });
  const { applications } = await service.listApplications();
  const pending = applications.find((item) => item.consentStatus === "pending");
  const approved = applications.find((item) => item.consentStatus === "approved");
  await assert.rejects(service.getTenantHistory({ applicationId: approved.id }), /settled preview payment/);
  await assert.rejects(service.settleDemoPayment(pending.id), /consent/);
  await assert.rejects(service.grantConsent({ applicationId: pending.id, approved: true }), /matching preview applicant/);
  await assert.rejects(service.createCheckoutSession({ applicationId: approved.id }), /Preview only—no payment/);
  await service.settleDemoPayment(approved.id);
  assert.equal((await service.getTenantHistory({ applicationId: approved.id })).references.length, 1);
  await service.signUp({ name: "Other owner", email: "other-owner@example.test", role: "landlord" });
  await assert.rejects(service.getTenantHistory({ applicationId: approved.id }), /Current applicant consent/);
  await assert.rejects(service.settleDemoPayment(approved.id), /another account/);
  await service.signIn({ email: "case-b@example.test" });
  await service.grantConsent({ applicationId: approved.id, approved: false });
  // Applicant inspection remains free after consent is withdrawn.
  assert.equal((await service.getTenantHistory({ applicationId: approved.id })).references.length, 1);
  await service.signIn({ email: "landlord@example.test" });
  await assert.rejects(service.getTenantHistory({ applicationId: approved.id }), /Current applicant consent/);
});

test("applicants can inspect and dispute their own fictional records without payment", async () => {
  const { createService } = await modulePromise, service = await createService({ storage: memoryStorage(), now: () => timestamp });
  await service.signIn({ email: "renter@example.test" });
  const { applications } = await service.listApplications(), applicationId = applications[0].id;
  const { references } = await service.listOwnReferences();
  assert.equal(references.length, 1);
  await service.grantConsent({ applicationId, approved: true });
  const dispute = await service.createDispute({ referenceId: references[0].id, reason: "This fictional record needs a correction for the demo." });
  assert.equal(dispute.status, "open");
  assert.equal((await service.listOwnReferences()).references[0].disputed, true);
  await service.signIn({ email: "landlord@example.test" });
  await service.settleDemoPayment(applicationId);
  assert.equal((await service.getTenantHistory({ applicationId })).references.length, 0);
  await assert.rejects(service.createDispute({ referenceId: references[0].id, reason: "An owner cannot dispute this record as the applicant." }), /Only the preview applicant/);
});

test("authorization expires and inaccessible storage falls back to memory", async () => {
  const { createService } = await modulePromise;
  let time = timestamp;
  const service = await createService({ storage: { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } }, now: () => time });
  await service.signIn({ email: "landlord@example.test" });
  const { applications } = await service.listApplications();
  const approved = applications.find((item) => item.consentStatus === "approved");
  await service.settleDemoPayment(approved.id);
  assert.equal((await service.getTenantHistory({ applicationId: approved.id })).references.length, 1);
  time += 31 * 86_400_000;
  await assert.rejects(service.getTenantHistory({ applicationId: approved.id }), /Current applicant consent/);
  await service.resetDemo();
  assert.equal(await service.getSession(), null);
  assert.equal((await service.getReviewAccess()).canRead, false);
});

test("reference form payloads stay pending and accept only factual supported categories", async () => {
  const { createService } = await modulePromise, service = await createService({ storage: memoryStorage(), now: () => timestamp });
  await service.signIn({ email: "landlord@example.test" });
  const applicationId = (await service.listApplications()).applications.find((item) => item.consentStatus === "approved").id;
  const reference = { applicationId, tenancyStart: "2024-03", tenancyEnd: "2025-09", rentPayment: "on_time", propertyCare: "ordinary_wear", communication: "responsive", summary: "This fictional applicant paid on time in the recorded preview tenancy.", relationshipConfirmed: true };
  await assert.rejects(service.submitTenantReference({ ...reference, rentPayment: "5 stars" }), /valid rentPayment/);
  await assert.rejects(service.submitTenantReference({ ...reference, summary: "\u0000".repeat(30) }), /Reference summary/);
  const result = await service.submitTenantReference(reference);
  assert.equal(result.status, "pending");
  await service.settleDemoPayment(applicationId);
  assert.ok((await service.getTenantHistory({ applicationId })).references.every((item) => item.id !== result.id));
  await service.signIn({ email: "case-b@example.test" });
  const own = (await service.listOwnReferences()).references.find((item) => item.id === result.id);
  assert.equal(own.status, "pending");
  assert.equal(own.summary, reference.summary);
});
