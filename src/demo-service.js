// Fictional, browser-local product preview. This module has no network or SDK dependencies.
const STORAGE_KEY = "rentremark_demo_v1";
const DAY = 86_400_000;
const clone = (value) => JSON.parse(JSON.stringify(value));
const check = (condition, message) => { if (!condition) throw new Error(message); };
const text = (value, label, minimum = 1, maximum = 2000) => {
  const clean = typeof value === "string" ? value.trim() : "";
  check(clean.length >= minimum && clean.length <= maximum && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(clean), `${label} must contain ${minimum}–${maximum} characters.`);
  return clean;
};
const email = (value) => {
  const clean = text(value, "Email", 3, 254).toLowerCase();
  check(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean), "Enter a valid email address.");
  return clean;
};
const rating = (value, label) => {
  check(Number.isInteger(value) && value >= 1 && value <= 5, `${label} must be between 1 and 5.`);
  return value;
};
function tenancy(data, now, forceEnded = false) {
  const currentResident = !forceEnded && data.currentResident === true;
  const validMonth = (value) => typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value)
    && value >= "1900-01" && value <= new Date(now).toISOString().slice(0, 7);
  check(validMonth(data.tenancyStart), "Choose a valid past or current tenancy start month.");
  check(currentResident || validMonth(data.tenancyEnd), "Choose a valid tenancy end month.");
  check(currentResident || data.tenancyEnd >= data.tenancyStart, "Tenancy end must follow its start.");
  return { tenancyStart: data.tenancyStart, tenancyEnd: currentResident ? null : data.tenancyEnd, currentResident };
}

function initialState(now) {
  const accounts = [
    { uid: "demo-renter", email: "renter@example.test", name: "Demo Renter", role: "tenant", emailVerified: true },
    { uid: "demo-landlord", email: "landlord@example.test", name: "Demo Property Owner", role: "landlord", emailVerified: true, landlordVerified: true },
    { uid: "demo-applicant-b", email: "case-b@example.test", name: "Demo Applicant B", role: "tenant", emailVerified: true },
  ];
  const propertyDetails = [
    ["juniper-house", "Juniper House", "Rochester", 4.4, [4.3, 4.6, 4.2], ["Responsive team", "Pet friendly"], "$1,250–$1,650"],
    ["larkspur-court", "Larkspur Court", "Buffalo", 3.8, [3.7, 4.0, 3.6], ["Quiet setting", "Parking"], "$1,100–$1,550"],
    ["cedar-commons", "Cedar Commons", "Syracuse", 4.7, [4.7, 4.8, 4.5], ["Quick repairs", "Shared courtyard"], "$1,300–$1,850"],
    ["orchard-place", "Orchard Place", "Rochester", 4.1, [4.0, 4.3, 3.9], ["Green space", "Laundry"], "$1,150–$1,600"],
    ["canal-terrace", "Canal Terrace", "Buffalo", 3.5, [3.4, 3.9, 3.2], ["Transit nearby", "Flexible layouts"], "$1,000–$1,400"],
    ["elmstone-lofts", "Elmstone Lofts", "Syracuse", 4.5, [4.4, 4.6, 4.5], ["Bright interiors", "Bike storage"], "$1,400–$1,950"],
  ];
  const properties = propertyDetails.map(([id, name, city, overallRating, values, tags, rentRange], index) => ({
    id, name, city, state: "NY", zip: "00000", address: `Fictional ${city} location · no real street address`,
    overallRating, reviewCount: 10, ratings: { landlord: values[0], leasing: values[1], maintenance: values[2] },
    team: [{ name: "Example Property Team", role: "Landlord" }, { name: "Demo Leasing Desk", role: "Leasing" }, { name: "Demo Maintenance Crew", role: "Maintenance" }],
    tags, rentRange, demo: true, demoLabel: "Fictional preview property", colorIndex: index,
  }));
  // These invented narratives are returned only after the preview review gate opens.
  const sampleNarratives = [
    { headline: "A comfortable stay and a helpful team", positives: "This fictional resident found the common areas clean and the leasing team easy to reach.", improvements: "This fictional resident would have appreciated clearer advance notice of routine maintenance.", overallRating: 5 },
    { headline: "Good everyday experience, with room to improve", positives: "In this invented example, the apartment layout worked well and move-in instructions were easy to follow.", improvements: "In this invented example, a repair needed a follow-up visit and the timeline could have been clearer.", overallRating: 4 },
    { headline: "Worth asking detailed questions on your tour", positives: "This sample review illustrates a resident appreciating the shared spaces and friendly staff.", improvements: "This sample review illustrates a request for more consistent updates on building work.", overallRating: 3 },
  ];
  const sampleRating = (average, index) => Math.floor(average) + Number(index < Math.round((average % 1) * 10));
  const reviews = properties.flatMap((property, index) => Array.from({ length: 10 }, (_, reviewIndex) => ({
    ...sampleNarratives[reviewIndex % sampleNarratives.length], id: `sample-${property.id}-${reviewIndex}`, propertyId: property.id,
    overallRating: sampleRating(property.overallRating, reviewIndex),
    authorUid: `fictional-resident-${index}-${reviewIndex}`, reviewerLabel: "Fictional demo resident",
    ratings: Object.fromEntries(Object.entries(property.ratings).map(([category, average]) => [category, sampleRating(average, reviewIndex)])),
    tenancyStart: "2025-01", tenancyEnd: "2026-06", currentResident: false, status: "published",
    createdAt: now - (reviewIndex + 1) * DAY, publishedAt: now - (reviewIndex + 1) * DAY, demo: true,
  })));
  return { version: 1, counter: 0, sessionUid: null, accounts, properties, reviews, applications: [], references: [], disputes: [], reports: [] };
}

/** Same async contract as firebase-service.js; injected storage/clock keep preview tests isolated. */
export async function createService(options = {}) {
  const now = options.now || Date.now;
  let storage = options.storage;
  if (storage === undefined) { try { storage = globalThis.localStorage; } catch { storage = null; } }
  let state;
  try {
    const saved = JSON.parse(storage?.getItem(STORAGE_KEY) || "null");
    if (saved?.version === 1 && Array.isArray(saved.accounts) && Array.isArray(saved.reviews)
      && Array.isArray(saved.properties) && Array.isArray(saved.applications) && Array.isArray(saved.references)) state = saved;
  } catch { /* A disabled or invalid store starts a fresh in-memory preview. */ }
  state ||= initialState(now());
  const listeners = new Set();
  const save = () => { try { storage?.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* Memory fallback. */ } };
  const nextId = (prefix) => `${prefix}-${++state.counter}`;
  const session = () => state.accounts.find((account) => account.uid === state.sessionUid) || null;
  const user = () => { const account = session(); check(account, "Sign in to the preview to continue."); return account; };
  const landlord = () => { const account = user(); check(account.role === "landlord" && account.landlordVerified, "Use a verified demo landlord account for this preview action."); return account; };
  const notify = () => { const current = clone(session()); for (const listener of listeners) queueMicrotask(() => { if (listeners.has(listener)) listener(clone(current), null); }); };
  const approvedCount = () => session() ? state.reviews.filter((review) => review.authorUid === session().uid && review.status === "published").length : 0;
  const application = (id) => { const value = state.applications.find((item) => item.id === id); check(value, "Preview application not found."); return value; };
  const status = (item) => {
    if (item.expiresAt <= now()) return "expired";
    if (item.consentStatus === "revoked") return "consent_revoked";
    if (item.consentStatus === "denied") return "consent_denied";
    if (item.consentStatus !== "approved") return "awaiting_consent";
    if (item.consentExpiresAt <= now()) return "consent_expired";
    return item.paymentStatus === "paid" ? "ready" : "awaiting_payment";
  };
  const isApplicant = (item, account) => item.applicantUid ? item.applicantUid === account.uid : item.applicantEmail === account.email;
  const viewApplication = (item, account) => ({ ...clone(item), status: status(item), viewerRole: item.landlordUid === account.uid ? "landlord" : "applicant", canAccess: item.landlordUid === account.uid && status(item) === "ready", demo: true });
  const publicReview = (review, own = false) => {
    const visible = { id: review.id, propertyId: review.propertyId, headline: review.headline, positives: review.positives,
      improvements: review.improvements, overallRating: review.overallRating, ratings: review.ratings,
      currentResident: review.currentResident, reviewerLabel: review.reviewerLabel, publishedAt: review.publishedAt || null, demo: true };
    if (own) Object.assign(visible, { tenancyStart: review.tenancyStart, tenancyEnd: review.tenancyEnd, status: review.status,
      createdAt: review.createdAt, moderationReason: review.moderationReason || null });
    return clone(visible);
  };
  const publicReference = ({ applicantUid, authorUid, ...reference }) => clone(reference);
  function seedApplications(account) {
    if (account.role !== "landlord" || state.applications.some((item) => item.landlordUid === account.uid)) return;
    for (const [index, applicantEmail] of ["renter@example.test", "case-b@example.test"].entries()) {
      const applicantUid = state.accounts.find((item) => item.email === applicantEmail).uid;
      const id = nextId("demo-application");
      state.applications.push({ id, landlordUid: account.uid, applicantEmail, applicantUid, applicantName: index ? "Demo Applicant B" : "Demo Renter",
        propertyAddress: index ? "Cedar Commons · fictional preview location" : "Juniper House · fictional preview location", purposeConfirmed: true,
        consentStatus: index ? "approved" : "pending", paymentStatus: "unpaid", createdAt: now() - index * DAY,
        expiresAt: now() + 30 * DAY, consentExpiresAt: index ? now() + 30 * DAY : 0, demo: true });
      state.references.push({ id: nextId("demo-reference"), applicationId: id, applicantUid, authorUid: "fictional-previous-owner", authorEmail: "previous-owner@example.test",
        propertyAddress: "Example prior rental · fictional location", tenancyStart: "2024-01", tenancyEnd: "2025-12", rentPayment: "on_time", propertyCare: "ordinary_wear", communication: "responsive",
        summary: "Fictional preview reference: recorded payments were on time; the home was returned with ordinary wear. This is invented sample data, not a person’s rental record.", status: "approved", disputed: false, createdAt: now() - 5 * DAY, demo: true });
    }
  }
  seedApplications(state.accounts.find((account) => account.uid === "demo-landlord"));
  save();

  return Object.freeze({
    demo: true, emulator: false, productionReady: false,
    onAuthChange(callback) {
      check(typeof callback === "function", "A sign-in callback is required."); listeners.add(callback);
      queueMicrotask(() => { if (listeners.has(callback)) callback(clone(session()), null); });
      return () => listeners.delete(callback);
    },
    async getSession() { return clone(session()); },
    async signIn({ email: address }) {
      const account = state.accounts.find((item) => item.email === email(address));
      check(account, "Create a local preview account first, or use renter@example.test or landlord@example.test.");
      state.sessionUid = account.uid; seedApplications(account); save(); notify(); return clone(account);
    },
    async signUp({ name, email: address, role }) {
      check(["tenant", "landlord"].includes(role), "Choose tenant or landlord.");
      const normalizedEmail = email(address);
      check(!state.accounts.some((account) => account.email === normalizedEmail), "A local preview account uses that email. Sign in instead.");
      const account = { uid: nextId("demo-user"), email: normalizedEmail, name: text(name, "Name", 1, 120), role, emailVerified: true, ...(role === "landlord" ? { landlordVerified: true } : {}) };
      // Passwords are deliberately neither read nor saved. This is not authentication.
      state.accounts.push(account); state.sessionUid = account.uid; seedApplications(account); save(); notify(); return clone(account);
    },
    async signOut() { state.sessionUid = null; save(); notify(); },
    async resetPassword(address) { email(address); return { demo: true, message: "Preview only—no password or email was sent. Preview passwords are not stored." }; },
    async resendVerification() { user(); return { demo: true, message: "Preview only—demo email verification is simulated. No email was sent." }; },
    async refreshSession() { return clone(user()); },
    async listProperties() { return clone(state.properties); },
    async getReviewAccess() { return { canRead: !!session() && approvedCount() > 0, approvedCount: approvedCount(), demo: true }; },
    async getPropertyReviews({ propertyId, sort = "recent" }) {
      user(); check(approvedCount() > 0, "Submit a firsthand preview review, then use the demo moderation button to unlock reviews.");
      check(["recent", "highest", "lowest"].includes(sort), "Choose a valid review order.");
      const reviews = state.reviews.filter((review) => review.propertyId === propertyId && review.status === "published");
      reviews.sort((a, b) => sort === "highest" ? b.overallRating - a.overallRating : sort === "lowest" ? a.overallRating - b.overallRating : b.publishedAt - a.publishedAt);
      return { reviews: reviews.map((review) => publicReview(review)), demo: true };
    },
    async submitReview(data) {
      const account = user(); check(data.relationshipConfirmed === true, "Confirm this describes your firsthand experience.");
      check(state.properties.some((property) => property.id === data.propertyId), "Choose a listed preview property.");
      check(!state.reviews.some((review) => review.authorUid === account.uid && review.propertyId === data.propertyId), "You already submitted a review for this preview property.");
      const ratings = {};
      for (const category of ["landlord", "leasing", "maintenance"]) if (data.ratings?.[category] != null && data.ratings[category] !== "") ratings[category] = rating(data.ratings[category], category);
      const review = { id: nextId("demo-review"), authorUid: account.uid, propertyId: data.propertyId, headline: text(data.headline, "Headline", 8, 120), positives: text(data.positives, "What worked well", 20), improvements: text(data.improvements, "What could improve", 20),
        overallRating: rating(data.overallRating, "Overall rating"), ratings, ...tenancy(data, now()), reviewerLabel: "Fictional demo resident", status: "pending", createdAt: now(), demo: true };
      state.reviews.push(review); save(); return { id: review.id, status: "pending", demo: true };
    },
    async listOwnReviews() { const account = user(); return { reviews: state.reviews.filter((review) => review.authorUid === account.uid).sort((a, b) => b.createdAt - a.createdAt).map((review) => publicReview(review, true)), demo: true }; },
    async approveLatestReview() {
      const account = user(), review = [...state.reviews].reverse().find((item) => item.authorUid === account.uid && item.status === "pending");
      check(review, "Submit a preview review before simulating moderation.");
      review.status = "published"; review.publishedAt = now(); review.moderationReason = "Demo-only approval simulation.";
      const property = state.properties.find((item) => item.id === review.propertyId);
      const published = state.reviews.filter((item) => item.propertyId === property.id && item.status === "published");
      property.reviewCount = published.length; property.overallRating = Math.round(published.reduce((sum, item) => sum + item.overallRating, 0) / published.length * 10) / 10;
      for (const category of ["landlord", "leasing", "maintenance"]) {
        const values = published.map((item) => item.ratings[category]).filter((value) => value != null);
        property.ratings[category] = values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 10) / 10 : null;
      }
      save(); return { id: review.id, status: "published", demo: true };
    },
    async listApplications() { const account = user(); return { applications: state.applications.filter((item) => item.landlordUid === account.uid || isApplicant(item, account)).map((item) => viewApplication(item, account)).sort((a, b) => b.createdAt - a.createdAt), demo: true }; },
    async createApplication(data) {
      const account = landlord(), applicantEmail = email(data.applicantEmail);
      check(applicantEmail !== account.email && data.purposeConfirmed === true, "Confirm a genuine rental application for another applicant.");
      const item = { id: nextId("demo-application"), landlordUid: account.uid, applicantEmail, propertyAddress: text(data.propertyAddress, "Rental property address", 8, 300), purposeConfirmed: true, consentStatus: "pending", paymentStatus: "unpaid", createdAt: now(), expiresAt: now() + 30 * DAY, consentExpiresAt: 0, demo: true };
      state.applications.push(item); save(); return { id: item.id, status: "awaiting_consent", demo: true };
    },
    async grantConsent({ applicationId, approved }) {
      const account = user(), item = application(applicationId);
      check(item.landlordUid !== account.uid && isApplicant(item, account), "Only the matching preview applicant can decide this request.");
      check(typeof approved === "boolean", "Choose whether to approve this request.");
      check(item.expiresAt > now(), "This preview request has expired.");
      item.applicantUid = account.uid; item.consentStatus = approved ? "approved" : item.consentStatus === "approved" ? "revoked" : "denied";
      item.consentExpiresAt = approved ? Math.min(item.expiresAt, now() + 30 * DAY) : now();
      save(); return { id: item.id, status: status(item), demo: true };
    },
    async grantDemoConsent(applicationId) {
      const account = landlord(), item = application(typeof applicationId === "object" ? applicationId.applicationId : applicationId);
      check(item.landlordUid === account.uid, "This preview application belongs to another account.");
      check(item.expiresAt > now(), "This preview request has expired.");
      item.applicantUid ||= state.accounts.find((candidate) => candidate.email === item.applicantEmail)?.uid || `fictional-applicant-${item.id}`;
      item.consentStatus = "approved"; item.consentExpiresAt = Math.min(item.expiresAt, now() + 30 * DAY);
      save(); return { id: item.id, status: status(item), demo: true, message: "Demo-only consent simulation; no applicant was contacted." };
    },
    async getScreeningPrice() { user(); return { configured: false, label: "Set your report price", amount: null, currency: null, formatted: null, demo: true }; },
    async createCheckoutSession() { throw new Error("Preview only—no payment is collected and no checkout is created. Use the explicit demo payment simulation."); },
    async settleDemoPayment(applicationId) {
      const account = landlord(), item = application(typeof applicationId === "object" ? applicationId.applicationId : applicationId);
      check(item.landlordUid === account.uid, "This preview application belongs to another account.");
      check(item.consentStatus === "approved" && item.applicantUid && item.consentExpiresAt > now() && item.expiresAt > now(), "Current preview applicant consent is required before simulating payment.");
      item.paymentStatus = "paid"; item.paidAt = now(); save(); return { id: item.id, status: status(item), demo: true, message: "Preview payment simulated. No charge occurred." };
    },
    async getTenantHistory({ applicationId }) {
      const account = user(), item = application(applicationId);
      const applicantSelf = isApplicant(item, account);
      check(applicantSelf || (account.role === "landlord" && account.landlordVerified && item.landlordUid === account.uid && status(item) === "ready"), "Current applicant consent and a settled preview payment are required to view this rental history.");
      const references = state.references.filter((reference) => reference.applicationId === item.id && (applicantSelf || (reference.status === "approved" && !reference.disputed)));
      return { references: references.map(publicReference), demo: true };
    },
    async submitTenantReference(data) {
      const account = landlord(), item = application(data.applicationId);
      check(item.landlordUid === account.uid, "This preview application belongs to another account.");
      check(item.consentStatus === "approved" && item.applicantUid && item.consentExpiresAt > now() && item.expiresAt > now(), "Current preview applicant consent is required.");
      check(data.relationshipConfirmed === true, "Confirm your firsthand landlord relationship.");
      check(!state.references.some((reference) => reference.applicationId === item.id && reference.authorUid === account.uid), "You already supplied a reference for this preview application.");
      const values = { rentPayment: ["on_time", "occasionally_late", "unpaid_balance", "not_recorded"], propertyCare: ["good", "ordinary_wear", "documented_damage", "not_recorded"], communication: ["responsive", "inconsistent", "not_recorded"] };
      const fields = {};
      for (const [field, allowed] of Object.entries(values)) { check(allowed.includes(data[field]), `Choose a valid ${field} value.`); fields[field] = data[field]; }
      const dates = tenancy(data, now(), true);
      const earliest = new Date(now()); earliest.setUTCFullYear(earliest.getUTCFullYear() - 7);
      check(dates.tenancyEnd >= earliest.toISOString().slice(0, 7), "This tenancy is outside the supported reference period.");
      const reference = { id: nextId("demo-reference"), applicationId: item.id, applicantUid: item.applicantUid, authorUid: account.uid, authorEmail: account.email, propertyAddress: item.propertyAddress,
        ...fields, ...dates, summary: text(data.summary, "Reference summary", 20), status: "pending", disputed: false, createdAt: now(), demo: true };
      state.references.push(reference); save(); return { id: reference.id, status: "pending", demo: true };
    },
    async listOwnReferences() { const account = user(); return { references: state.references.filter((reference) => reference.applicantUid === account.uid).map(publicReference), demo: true }; },
    async createDispute({ referenceId, reason }) {
      const account = user(), reference = state.references.find((item) => item.id === referenceId);
      check(reference?.applicantUid === account.uid, "Only the preview applicant described can dispute this reference.");
      check(!reference.disputed, "An investigation is already open for this preview reference.");
      const dispute = { id: nextId("demo-dispute"), referenceId, applicantUid: account.uid, reason: text(reason, "Dispute details", 10), status: "open", createdAt: now(), dueAt: now() + 30 * DAY, demo: true };
      reference.disputed = true; reference.disputeId = dispute.id; state.disputes.push(dispute); save(); return { id: dispute.id, status: "open", demo: true };
    },
    async reportReview({ reviewId, reason }) {
      const account = user(); check(approvedCount() > 0, "Unlock preview reviews before reporting one.");
      check(state.reviews.some((review) => review.id === reviewId && review.status === "published"), "Published preview review not found.");
      const report = { id: nextId("demo-report"), reviewId, reporterUid: account.uid, reason: text(reason, "Report reason", 10, 1000), status: "open", demo: true };
      state.reports.push(report); save(); return { id: report.id, status: "open", demo: true };
    },
    async resetDemo() { state = initialState(now()); seedApplications(state.accounts.find((account) => account.uid === "demo-landlord")); save(); notify(); return { demo: true }; },
  });
}
