"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const p = require("../functions/src/domain");
const NOW = Date.UTC(2026, 11, 12);
const auth = { uid: "tenant-1", token: { email: "Resident@EXAMPLE.com", email_verified: true } };
const goodReview = { propertyId: "property-1", headline: "Responsive maintenance team", positives: "The maintenance team responded within a day.", improvements: "The common-area lights could be repaired sooner.", overallRating: 4, tenancyStart: "2025-01", tenancyEnd: "2026-10", relationshipConfirmed: true, ratings: { maintenance: 5 } };
const goodApplication = { landlordUid: "owner", applicantUid: "tenant", purposeConfirmed: true, consentStatus: "approved", paymentStatus: "paid", paymentLiveMode: false, expiresAt: NOW + 1000, consentExpiresAt: NOW + 1000 };
const goodReference = { applicationId: "case-1", relationshipConfirmed: true, tenancyStart: "2024-01", tenancyEnd: "2025-02", rentPayment: "on_time", propertyCare: "ordinary_wear", communication: "responsive", summary: "Rent was received on time during the documented tenancy." };
const payment = { sessionId: "cs_1", applicationId: "case-1", landlordUid: "owner", priceId: "price_1", amount: 1500, currency: "usd" };
const session = { id: "cs_1", mode: "payment", status: "complete", payment_status: "paid", livemode: false, client_reference_id: "case-1", metadata: { applicationId: "case-1", landlordUid: "owner" }, amount_total: 1500, currency: "usd", line_items: { data: [{ price: { id: "price_1" }, quantity: 1 }], has_more: false } };
const rejects = (fn, code) => assert.throws(fn, (error) => error instanceof p.PolicyError && error.code === code);

test("authentication requires verified identity; a profile role cannot create authority", () => {
  rejects(() => p.authUser(null), "unauthenticated");
  rejects(() => p.authUser({ ...auth, token: { ...auth.token, email_verified: false } }), "failed-precondition");
  assert.equal(p.authUser(auth).email, "resident@example.com");
  rejects(() => p.adminUser({ ...auth, token: { ...auth.token, role: "admin", admin: "true" } }), "permission-denied");
  rejects(() => p.requireLandlord({ role: "landlord", paid: true }, NOW), "permission-denied");
  rejects(() => p.requireLandlord({ status: "verified", expiresAt: NOW - 1 }, NOW), "permission-denied");
  p.requireLandlord({ status: "verified", expiresAt: new Date(NOW + 1) }, NOW);
});

test("a contribution must be a valid firsthand review and cannot inject ownership/status", () => {
  const actual = p.reviewInput({ ...goodReview, status: "published", authorUid: "victim", approvedCount: 1 }, NOW);
  assert.equal(actual.status, undefined); assert.equal(actual.authorUid, undefined); assert.equal(actual.approvedCount, undefined);
  rejects(() => p.reviewInput({ ...goodReview, relationshipConfirmed: false }, NOW), "invalid-argument");
  rejects(() => p.reviewInput({ ...goodReview, overallRating: "5" }, NOW), "invalid-argument");
  rejects(() => p.reviewInput({ ...goodReview, tenancyStart: "2027-01" }, NOW), "invalid-argument");
  rejects(() => p.reviewInput({ ...goodReview, tenancyEnd: "2024-01" }, NOW), "invalid-argument");
  rejects(() => p.reviewInput({ ...goodReview, ratings: { maintenance: 8 } }, NOW), "invalid-argument");
  rejects(() => p.reviewInput({ ...goodReview, propertyId: "properties/secret" }, NOW), "invalid-argument");
});

test("access depends on positive integer server approval count", () => {
  for (const data of [null, { contributed: true }, { approvedCount: "1" }, { approvedCount: 0 }, { approvedCount: -1 }]) assert.equal(p.hasReviewAccess(data), false);
  assert.equal(p.hasReviewAccess({ approvedCount: 1 }), true);
});

test("paid applicant access fails closed for every independent authorization boundary", () => {
  p.requireApplicationAccess(goodApplication, "owner", NOW);
  for (const patch of [{ applicantUid: null }, { purposeConfirmed: false }, { consentStatus: "pending" }, { consentStatus: "revoked" }, { paymentStatus: "unpaid" }, { paymentStatus: "revoked" }, { consentExpiresAt: NOW }, { expiresAt: NOW }]) rejects(() => p.requireApplicationAccess({ ...goodApplication, ...patch }, "owner", NOW), patch.applicantUid === null || patch.purposeConfirmed === false ? "permission-denied" : "failed-precondition");
  rejects(() => p.requireApplicationAccess(goodApplication, "unrelated-landlord", NOW), "permission-denied");
  rejects(() => p.requireApplicationAccess(goodApplication, "owner", NOW, true), "failed-precondition");
  rejects(() => p.requireApplicationAccess({ ...goodApplication, paymentLiveMode: undefined }, "owner", NOW), "failed-precondition");
});

test("references require exact separately verified source tenancy and freshness", () => {
  const input = p.referenceInput(goodReference, NOW);
  const permit = { status: "verified", authorUid: auth.uid, applicantUid: "tenant", expiresAt: NOW + 1, tenancyStart: "2024-01", tenancyEnd: "2025-02" };
  p.requireReferenceAuthorization(permit, goodApplication, p.authUser(auth), input, NOW);
  for (const patch of [{ authorUid: "other" }, { applicantUid: "other" }, { status: "self_reported" }, { expiresAt: NOW }, { tenancyEnd: "2025-03" }]) rejects(() => p.requireReferenceAuthorization({ ...permit, ...patch }, goodApplication, p.authUser(auth), input, NOW), "permission-denied");
  rejects(() => p.referenceInput({ ...goodReference, rentPayment: "5 stars" }, NOW), "invalid-argument");
  rejects(() => p.referenceInput({ ...goodReference, tenancyStart: "2010-01", tenancyEnd: "2015-02" }, NOW), "invalid-argument");
});

test("settlement requires exact session, purpose, mode, price, amount, and currency", () => {
  p.verifyPaidSession(session, payment, false);
  for (const patch of [{ id: "cs_other" }, { mode: "subscription" }, { status: "open" }, { payment_status: "unpaid" }, { livemode: true }, { client_reference_id: "other" }, { metadata: { applicationId: "case-1", landlordUid: "other" } }, { amount_total: 1 }, { currency: "eur" }, { line_items: { data: [{ price: { id: "different" }, quantity: 1 }], has_more: false } }]) assert.throws(() => p.verifyPaidSession({ ...session, ...patch }, payment, false), p.PolicyError);
});

test("reader DTO omits resident identity, private moderation and confirmation evidence", () => {
  const actual = p.publicReview("review", { ...goodReview, authorUid: "secret", authorEmail: "private@example.com", moderationReason: "private", publishedAt: new Date(NOW) });
  assert.equal(actual.reviewerLabel, "Verified resident"); assert.equal(actual.publishedAt, NOW);
  for (const field of ["authorUid", "authorEmail", "relationshipConfirmed", "moderationReason", "tenancyStart", "tenancyEnd"]) assert.equal(actual[field], undefined);
});

test("configured pricing formats actual currency minor units", () => {
  assert.equal(p.formatPrice(1500, "usd"), "$15.00");
  assert.equal(p.formatPrice(1500, "jpy"), "¥1,500");
  assert.match(p.formatPrice(1500, "bhd"), /1\.500/);
});
