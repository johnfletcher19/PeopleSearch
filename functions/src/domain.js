"use strict";

const { createHash } = require("node:crypto");

class PolicyError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function fail(code, message) { throw new PolicyError(code, message); }
function check(value, code, message) { if (!value) fail(code, message); }
function text(value, field, min = 1, max = 2000) {
  check(typeof value === "string", "invalid-argument", `${field} is required.`);
  const clean = value.trim();
  check(clean.length >= min && clean.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(clean), "invalid-argument", `${field} must contain ${min}–${max} characters.`);
  return clean;
}
function id(value, field = "id") {
  const clean = text(value, field, 1, 128);
  check(!clean.includes("/") && clean !== "." && clean !== ".." && !/^__.*__$/.test(clean), "invalid-argument", `${field} is invalid.`);
  return clean;
}
function digest(...parts) { return createHash("sha256").update(parts.join("\0")).digest("hex"); }
function email(value) {
  const clean = text(value, "Email", 3, 254).toLowerCase();
  check(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean), "invalid-argument", "Enter a valid email address.");
  return clean;
}
function millis(value) { return value?.toMillis ? value.toMillis() : value instanceof Date ? value.getTime() : Number(value || 0); }
function authUser(auth, verified = true) {
  check(auth?.uid, "unauthenticated", "Sign in to continue.");
  if (verified) check(auth.token?.email_verified === true && auth.token?.email, "failed-precondition", "Verify your email before continuing.");
  return { uid: auth.uid, email: auth.token?.email ? email(auth.token.email) : null, admin: auth.token?.admin === true };
}
function adminUser(auth) { const user = authUser(auth); check(user.admin, "permission-denied", "Administrator access is required."); return user; }
function requireLandlord(verification, now) {
  check(verification?.status === "verified" && millis(verification.expiresAt) > now, "permission-denied", "Your landlord account must be verified by an administrator.");
}
function month(value, field, now) {
  const clean = text(value, field, 7, 7);
  check(/^\d{4}-(0[1-9]|1[0-2])$/.test(clean) && clean >= "1900-01" && clean <= new Date(now).toISOString().slice(0, 7), "invalid-argument", `${field} must be a valid past or current month.`);
  return clean;
}
function tenancy(data, now) {
  const tenancyStart = month(data.tenancyStart, "Tenancy start", now);
  const currentResident = data.currentResident === true;
  const tenancyEnd = currentResident ? null : month(data.tenancyEnd, "Tenancy end", now);
  check(!tenancyEnd || tenancyEnd >= tenancyStart, "invalid-argument", "Tenancy end must be after its start.");
  return { tenancyStart, tenancyEnd, currentResident };
}
function rating(value, field) { check(Number.isInteger(value) && value >= 1 && value <= 5, "invalid-argument", `${field} must be between 1 and 5.`); return value; }
function reviewInput(data, now) {
  check(data?.relationshipConfirmed === true, "invalid-argument", "Confirm that this review describes your own rental experience.");
  const ratings = {};
  for (const category of ["landlord", "leasing", "maintenance"]) {
    if (data.ratings?.[category] != null && data.ratings[category] !== "") ratings[category] = rating(data.ratings[category], category);
  }
  return {
    propertyId: id(data.propertyId, "Property"), headline: text(data.headline, "Headline", 8, 120),
    positives: text(data.positives, "What worked well", 20, 2000), improvements: text(data.improvements, "What could improve", 20, 2000),
    overallRating: rating(data.overallRating, "Overall rating"), ratings, ...tenancy(data, now), relationshipConfirmed: true,
  };
}
function hasReviewAccess(entitlement) { return Number.isInteger(entitlement?.approvedCount) && entitlement.approvedCount > 0; }
function applicationStatus(application, now) {
  if (millis(application.expiresAt) <= now) return "expired";
  if (application.consentStatus === "revoked") return "consent_revoked";
  if (application.consentStatus === "denied") return "consent_denied";
  if (application.consentStatus !== "approved") return "awaiting_consent";
  if (millis(application.consentExpiresAt) <= now) return "consent_expired";
  return application.paymentStatus === "paid" ? "ready" : application.paymentStatus === "revoked" ? "payment_revoked" : "awaiting_payment";
}
function requireApplicationAccess(application, landlordUid, now, expectedLiveMode = false) {
  check(application?.landlordUid === landlordUid, "permission-denied", "This application is not available to your account.");
  check(application.purposeConfirmed === true && application.applicantUid, "permission-denied", "A verified applicant and housing purpose are required.");
  check(applicationStatus(application, now) === "ready", "failed-precondition", "Current applicant consent and a settled payment are required.");
  check(application.paymentLiveMode === expectedLiveMode, "failed-precondition", "This payment belongs to a different Stripe environment. Start a new application request.");
}
function referenceInput(data, now) {
  check(data?.relationshipConfirmed === true, "invalid-argument", "Confirm your own landlord relationship with the applicant.");
  const values = { rentPayment: ["on_time", "occasionally_late", "unpaid_balance", "not_recorded"], propertyCare: ["good", "ordinary_wear", "documented_damage", "not_recorded"], communication: ["responsive", "inconsistent", "not_recorded"] };
  const result = {};
  for (const [field, allowed] of Object.entries(values)) { check(allowed.includes(data[field]), "invalid-argument", `Choose a valid ${field} value.`); result[field] = data[field]; }
  const dates = tenancy({ ...data, currentResident: false }, now);
  const earliest = new Date(now); earliest.setUTCFullYear(earliest.getUTCFullYear() - 7);
  // Conservative product limit: do not sell references for tenancies ending over seven years ago.
  check(dates.tenancyEnd >= earliest.toISOString().slice(0, 7), "invalid-argument", "This tenancy is outside the supported reference period.");
  return { ...result, ...dates, summary: text(data.summary, "Reference summary", 20, 2000), relationshipConfirmed: true };
}
function requireReferenceAuthorization(authorization, application, user, input, now) {
  check(authorization?.status === "verified" && authorization.authorUid === user.uid && authorization.applicantUid === application.applicantUid && millis(authorization.expiresAt) > now && authorization.tenancyStart === input.tenancyStart && authorization.tenancyEnd === input.tenancyEnd, "permission-denied", "An administrator must verify this past tenancy before you can submit its reference.");
}
function verifyPaidSession(session, payment, expectedLiveMode) {
  check(session?.id === payment.sessionId && session.mode === "payment" && session.status === "complete" && session.payment_status === "paid", "failed-precondition", "Checkout has not settled.");
  check(session.livemode === expectedLiveMode && session.client_reference_id === payment.applicationId && session.metadata?.applicationId === payment.applicationId && session.metadata?.landlordUid === payment.landlordUid, "permission-denied", "Checkout does not match this application.");
  check(session.amount_total === payment.amount && session.currency === payment.currency, "permission-denied", "Checkout amount or currency does not match.");
  const items = session.line_items?.data || [];
  check(items.length === 1 && items[0].price?.id === payment.priceId && items[0].quantity === 1 && !session.line_items.has_more, "permission-denied", "Checkout price does not match.");
}
function formatPrice(amount, currency) {
  const formatter = new Intl.NumberFormat("en-US", { style: "currency", currency });
  return formatter.format(amount / (10 ** formatter.resolvedOptions().maximumFractionDigits));
}
function publicReview(idValue, review) {
  return { id: idValue, propertyId: review.propertyId, headline: review.headline, positives: review.positives, improvements: review.improvements, overallRating: review.overallRating, ratings: review.ratings, currentResident: review.currentResident, reviewerLabel: "Verified resident", publishedAt: millis(review.publishedAt) };
}
function referenceView(idValue, reference) {
  return { id: idValue, applicationId: reference.applicationId, propertyAddress: reference.propertyAddress, tenancyStart: reference.tenancyStart, tenancyEnd: reference.tenancyEnd, rentPayment: reference.rentPayment, propertyCare: reference.propertyCare, communication: reference.communication, summary: reference.summary, status: reference.status, disputed: reference.disputed === true, createdAt: millis(reference.createdAt), disputeResolution: reference.disputeResolution || null };
}

module.exports = { PolicyError, fail, check, text, id, digest, email, millis, authUser, adminUser, requireLandlord, month, tenancy, reviewInput, hasReviewAccess, applicationStatus, requireApplicationAccess, referenceInput, requireReferenceAuthorization, verifyPaidSession, formatPrice, publicReview, referenceView };
