"use strict";

const p = require("./domain");
const DAY = 86_400_000;

// All private collections below are accessible only through the Admin SDK.
// Authentication, authority, consent and settlement are checked again on each read.
function createWorkflows({ db, stripeFactory, config, now = Date.now }) {
  const date = (time = now()) => new Date(time);
  const record = (snapshot, message = "Record not found.") => { p.check(snapshot.exists, "not-found", message); return snapshot.data(); };
  const ref = (collection, key) => db.collection(collection).doc(p.id(key));
  const audit = (writer, actorUid, action, subjectId, extra = {}) => writer.set(db.collection("auditLog").doc(), { actorUid, action, subjectId, ...extra, createdAt: date() });
  const log = async (actorUid, action, subjectId, extra) => db.collection("auditLog").add({ actorUid, action, subjectId, ...extra, createdAt: date() });
  const verification = async (user) => { const snapshot = await ref("landlordVerifications", user.uid).get(); p.requireLandlord(snapshot.data(), now()); };
  const access = async (user) => { const snapshot = await ref("reviewAccess", user.uid).get(); return snapshot.data() || { approvedCount: 0 }; };
  async function limit(user, action, maximum) {
    const key = p.digest(user.uid, action, Math.floor(now() / DAY));
    await db.runTransaction(async (tx) => {
      const target = ref("rateLimits", key), snapshot = await tx.get(target), count = snapshot.data()?.count || 0;
      p.check(count < maximum, "resource-exhausted", "Daily limit reached. Try again tomorrow.");
      tx.set(target, { count: count + 1, expiresAt: date(now() + 2 * DAY) });
    });
  }
  function applicationView(id, data, user) {
    const computedStatus = p.applicationStatus(data, now());
    const status = computedStatus === "ready" && data.paymentLiveMode !== config.liveMode() ? "payment_mode_mismatch" : computedStatus;
    return { id, applicantEmail: data.applicantEmail, propertyAddress: data.propertyAddress, purposeConfirmed: data.purposeConfirmed, viewerRole: data.landlordUid === user.uid ? "landlord" : "applicant", status, consentStatus: data.consentStatus, paymentStatus: data.paymentStatus, createdAt: p.millis(data.createdAt), expiresAt: p.millis(data.expiresAt), consentExpiresAt: p.millis(data.consentExpiresAt), canAccess: data.landlordUid === user.uid && status === "ready" };
  }
  function reportableReference(reference) {
    const earliest = new Date(now()); earliest.setUTCFullYear(earliest.getUTCFullYear() - 7);
    return !reference.disputed && reference.tenancyEnd >= earliest.toISOString().slice(0, 7);
  }
  function paymentConfiguration() {
    p.check(config.priceId() && config.appUrl(), "failed-precondition", "Paid screening is not configured yet.");
    const url = new URL(config.appUrl());
    p.check(url.protocol === "https:" || (config.emulator && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)), "failed-precondition", "The application URL must use HTTPS.");
    return url;
  }

  const handlers = {
    async getReviewAccess(request) {
      const user = p.authUser(request.auth, false);
      if (!request.auth.token?.email_verified) return { canRead: false, approvedCount: 0 };
      const data = await access(user);
      return { canRead: p.hasReviewAccess(data), approvedCount: data.approvedCount || 0 };
    },

    async submitReview(request) {
      const user = p.authUser(request.auth), data = p.reviewInput(request.data, now());
      await limit(user, "submitReview", 10);
      const reviewId = p.digest(user.uid, data.propertyId), target = ref("reviews", reviewId);
      await db.runTransaction(async (tx) => {
        const [property, existing] = await Promise.all([tx.get(ref("properties", data.propertyId)), tx.get(target)]);
        p.check(property.exists, "not-found", "Choose a listed property.");
        p.check(!existing.exists, "already-exists", "You have already submitted a review for this property. Contact moderation to correct it.");
        tx.create(target, { ...data, authorUid: user.uid, status: "pending", createdAt: date(), updatedAt: date() });
        audit(tx, user.uid, "review.submitted", reviewId);
      });
      return { id: reviewId, status: "pending" };
    },

    async listOwnReviews(request) {
      const user = p.authUser(request.auth), result = await db.collection("reviews").where("authorUid", "==", user.uid).limit(100).get();
      return { reviews: result.docs.map((doc) => { const data = doc.data(); return { ...p.publicReview(doc.id, data), tenancyStart: data.tenancyStart, tenancyEnd: data.tenancyEnd, status: data.status, createdAt: p.millis(data.createdAt), moderationReason: data.moderationReason || null }; }).sort((a, b) => b.createdAt - a.createdAt) };
    },

    async getPropertyReviews(request) {
      const user = p.authUser(request.auth), propertyId = p.id(request.data?.propertyId, "Property"), sort = request.data?.sort || "recent";
      p.check(["recent", "highest", "lowest"].includes(sort), "invalid-argument", "Choose a valid review order.");
      return db.runTransaction(async (tx) => {
        const entitlement = await tx.get(ref("reviewAccess", user.uid));
        p.check(p.hasReviewAccess(entitlement.data()), "permission-denied", "Contribute a firsthand review and wait for approval to read resident reviews.");
        let query = db.collection("reviews").where("propertyId", "==", propertyId).where("status", "==", "published");
        if (sort !== "recent") query = query.orderBy("overallRating", sort === "highest" ? "desc" : "asc");
        const results = await tx.get(query.orderBy("publishedAt", "desc").limit(50));
        audit(tx, user.uid, "reviews.read", propertyId, { count: results.size });
        return { reviews: results.docs.map((doc) => p.publicReview(doc.id, doc.data())) };
      });
    },

    async moderateReview(request) {
      const user = p.adminUser(request.auth), reviewId = p.id(request.data?.reviewId), decision = request.data?.decision;
      p.check(["approve", "reject", "unpublish"].includes(decision), "invalid-argument", "Choose approve, reject or unpublish.");
      const reason = p.text(request.data?.reason || "Reviewed by moderation.", "Moderation reason", 3, 500), target = ref("reviews", reviewId);
      await db.runTransaction(async (tx) => {
        const review = record(await tx.get(target)), propertyRef = ref("properties", review.propertyId), statsRef = ref("reviewStatistics", review.propertyId), accessRef = ref("reviewAccess", review.authorUid);
        const [property, statsSnapshot, accessSnapshot] = await Promise.all([tx.get(propertyRef), tx.get(statsRef), tx.get(accessRef)]);
        p.check(property.exists, "not-found", "Property no longer exists.");
        const status = decision === "approve" ? "published" : decision === "reject" ? "rejected" : "removed";
        const delta = Number(status === "published") - Number(review.status === "published");
        const stats = statsSnapshot.data() || { count: 0, overallSum: 0, sums: {}, counts: {} };
        stats.count = Math.max(0, stats.count + delta); stats.overallSum += delta * review.overallRating;
        for (const category of ["landlord", "leasing", "maintenance"]) {
          stats.sums[category] = (stats.sums[category] || 0) + delta * (review.ratings[category] || 0);
          stats.counts[category] = (stats.counts[category] || 0) + delta * Number(review.ratings[category] != null);
        }
        const ratings = Object.fromEntries(["landlord", "leasing", "maintenance"].map((key) => [key, stats.counts[key] ? Math.round(stats.sums[key] / stats.counts[key] * 10) / 10 : null]));
        tx.update(target, { status, moderationReason: reason, moderatedBy: user.uid, updatedAt: date(), ...(status === "published" ? { publishedAt: date() } : {}) });
        tx.set(statsRef, stats);
        tx.update(propertyRef, { overallRating: stats.count ? Math.round(stats.overallSum / stats.count * 10) / 10 : null, reviewCount: stats.count, ratings, updatedAt: date() });
        tx.set(accessRef, { approvedCount: Math.max(0, (accessSnapshot.data()?.approvedCount || 0) + delta), updatedAt: date() });
        audit(tx, user.uid, `review.${status}`, reviewId);
      });
      return { id: reviewId, status: decision === "approve" ? "published" : decision === "reject" ? "rejected" : "removed" };
    },

    async reportReview(request) {
      const user = p.authUser(request.auth), reviewId = p.id(request.data?.reviewId), reason = p.text(request.data?.reason, "Report reason", 10, 1000);
      p.check(p.hasReviewAccess(await access(user)), "permission-denied", "Review access is required to report this review.");
      const review = record(await ref("reviews", reviewId).get());
      p.check(review.status === "published", "not-found", "Published review not found.");
      await limit(user, "reportReview", 20);
      const reportId = p.digest(user.uid, reviewId), target = ref("reviewReports", reportId);
      await target.set({ reviewId, reporterUid: user.uid, reason, status: "open", createdAt: date() });
      return { id: reportId, status: "open" };
    },

    async createApplication(request) {
      const user = p.authUser(request.auth); await verification(user);
      const applicantEmail = p.email(request.data?.applicantEmail), propertyAddress = p.text(request.data?.propertyAddress, "Rental property address", 8, 300);
      p.check(applicantEmail !== user.email && request.data?.purposeConfirmed === true, "invalid-argument", "Confirm a genuine rental application for this applicant.");
      await limit(user, "createApplication", 30);
      const target = db.collection("applications").doc();
      const batch = db.batch();
      batch.create(target, { landlordUid: user.uid, applicantEmail, propertyAddress, purposeConfirmed: true, purposeCertifiedAt: date(), consentStatus: "pending", paymentStatus: "unpaid", createdAt: date(), expiresAt: date(now() + 30 * DAY) });
      audit(batch, user.uid, "application.created", target.id);
      await batch.commit();
      return { id: target.id, status: "awaiting_consent" };
    },

    async listApplications(request) {
      const user = p.authUser(request.auth);
      const [owned, applicant, boundApplicant] = await Promise.all([
        db.collection("applications").where("landlordUid", "==", user.uid).limit(100).get(),
        db.collection("applications").where("applicantEmail", "==", user.email).limit(100).get(),
        db.collection("applications").where("applicantUid", "==", user.uid).limit(100).get(),
      ]);
      const documents = new Map([...owned.docs, ...applicant.docs, ...boundApplicant.docs].filter((doc) => {
        const data = doc.data();
        return data.landlordUid === user.uid || !data.applicantUid || data.applicantUid === user.uid;
      }).map((doc) => [doc.id, doc]));
      return { applications: [...documents.values()].map((doc) => applicationView(doc.id, doc.data(), user)).sort((a, b) => b.createdAt - a.createdAt) };
    },

    async grantConsent(request) {
      const user = p.authUser(request.auth), applicationId = p.id(request.data?.applicationId), approved = request.data?.approved;
      p.check(typeof approved === "boolean", "invalid-argument", "Choose whether to approve this request.");
      let status;
      await db.runTransaction(async (tx) => {
        const target = ref("applications", applicationId), application = record(await tx.get(target));
        p.check(application.landlordUid !== user.uid && (application.applicantUid ? application.applicantUid === user.uid : application.applicantEmail === user.email), "permission-denied", "Only the matching verified applicant can decide this request.");
        p.check(p.millis(application.expiresAt) > now(), "failed-precondition", "This application request has expired.");
        const consentStatus = approved ? "approved" : application.consentStatus === "approved" ? "revoked" : "denied";
        const changes = { applicantUid: user.uid, consentStatus, consentedAt: date(), consentExpiresAt: date(approved ? Math.min(p.millis(application.expiresAt), now() + 30 * DAY) : now()) };
        status = p.applicationStatus({ ...application, ...changes }, now());
        tx.update(target, changes); audit(tx, user.uid, `consent.${consentStatus}`, applicationId);
      });
      return { id: applicationId, status };
    },

    async getScreeningPrice(request) {
      p.authUser(request.auth);
      if (!config.priceId()) return { configured: false, amount: null, currency: null, formatted: null };
      const price = await stripeFactory().prices.retrieve(config.priceId());
      p.check(price.active && !price.recurring && Number.isInteger(price.unit_amount) && price.unit_amount > 0 && price.livemode === config.liveMode(), "failed-precondition", "A valid one-time screening price has not been configured.");
      return { configured: true, amount: price.unit_amount, currency: price.currency, formatted: p.formatPrice(price.unit_amount, price.currency) };
    },

    async createCheckoutSession(request) {
      const user = p.authUser(request.auth); await verification(user);
      const applicationId = p.id(request.data?.applicationId), applicationRef = ref("applications", applicationId), orderRef = ref("checkoutOrders", applicationId);
      const appUrl = paymentConfiguration(), stripe = stripeFactory(), price = await stripe.prices.retrieve(config.priceId());
      p.check(price.active && !price.recurring && Number.isInteger(price.unit_amount) && price.unit_amount > 0 && price.livemode === config.liveMode(), "failed-precondition", "A valid one-time screening price has not been configured.");
      let order;
      await db.runTransaction(async (tx) => {
        const [appSnapshot, orderSnapshot] = await Promise.all([tx.get(applicationRef), tx.get(orderRef)]), application = record(appSnapshot);
        p.check(application.landlordUid === user.uid && application.purposeConfirmed === true, "permission-denied", "This application is not available to your account.");
        p.check(application.applicantUid && application.consentStatus === "approved" && p.millis(application.consentExpiresAt) > now() && p.millis(application.expiresAt) > now(), "failed-precondition", "The applicant must grant current consent before checkout.");
        p.check(application.paymentStatus !== "paid" && application.paymentStatus !== "revoked", "failed-precondition", "This application already has a payment record.");
        order = orderSnapshot.data() || { applicationId, landlordUid: user.uid, priceId: price.id, amount: price.unit_amount, currency: price.currency, status: "creating", createdAt: date() };
        p.check(!["revoked", "paid"].includes(order.status), "failed-precondition", "This checkout is no longer available.");
        p.check(order.priceId === price.id && order.amount === price.unit_amount && order.currency === price.currency, "failed-precondition", "The configured price changed. Start a new application request to use the current price.");
        if (!orderSnapshot.exists) tx.create(orderRef, order);
      });
      if (order.sessionId) {
        const existing = await stripe.checkout.sessions.retrieve(order.sessionId);
        p.check(existing.status === "open" && existing.url, "failed-precondition", "This checkout is closed. Use a new application request if payment expired.");
        return { url: existing.url };
      }
      const success = new URL(appUrl); success.searchParams.set("checkout", "success"); success.searchParams.set("applicationId", applicationId);
      const cancel = new URL(appUrl); cancel.searchParams.set("checkout", "cancelled"); cancel.searchParams.set("applicationId", applicationId);
      const session = await stripe.checkout.sessions.create({
        mode: "payment", line_items: [{ price: order.priceId, quantity: 1 }], payment_method_types: ["card"],
        client_reference_id: applicationId, metadata: { applicationId, landlordUid: user.uid },
        payment_intent_data: { metadata: { applicationId, landlordUid: user.uid } },
        success_url: success.toString(), cancel_url: cancel.toString(),
      }, { idempotencyKey: `rental-history-${applicationId}` });
      p.check(session.url, "internal", "Checkout could not be created.");
      await db.runTransaction(async (tx) => {
        const current = record(await tx.get(orderRef));
        p.check(!current.sessionId || current.sessionId === session.id, "aborted", "A different checkout is already attached.");
        tx.update(orderRef, { sessionId: session.id, status: ["paid", "revoked"].includes(current.status) ? current.status : "pending", updatedAt: date() });
        tx.update(applicationRef, { checkoutSessionId: session.id }); audit(tx, user.uid, "checkout.created", applicationId);
      });
      return { url: session.url };
    },

    async getTenantHistory(request) {
      const user = p.authUser(request.auth);
      const applicationId = p.id(request.data?.applicationId);
      // Recheck consent after obtaining references so a transaction cannot return a stale grant.
      return db.runTransaction(async (tx) => {
        const [applicationSnapshot, landlordSnapshot] = await Promise.all([tx.get(ref("applications", applicationId)), tx.get(ref("landlordVerifications", user.uid))]);
        p.requireLandlord(landlordSnapshot.data(), now());
        const application = record(applicationSnapshot);
        p.requireApplicationAccess(application, user.uid, now(), config.liveMode());
        const result = await tx.get(db.collection("tenantReferences").where("applicationId", "==", applicationId).where("status", "==", "approved").limit(100));
        const references = result.docs.filter((doc) => reportableReference(doc.data())).map((doc) => p.referenceView(doc.id, doc.data()));
        audit(tx, user.uid, "tenant-history.read", applicationId, { count: references.length });
        return { references };
      });
    },

    async submitTenantReference(request) {
      const user = p.authUser(request.auth); await verification(user);
      const applicationId = p.id(request.data?.applicationId), data = p.referenceInput(request.data, now()), referenceId = p.digest(applicationId, user.uid);
      await db.runTransaction(async (tx) => {
        const target = ref("tenantReferences", referenceId);
        const [appSnapshot, authorizationSnapshot, existing] = await Promise.all([tx.get(ref("applications", applicationId)), tx.get(ref("referenceAuthorizations", referenceId)), tx.get(target)]);
        const application = record(appSnapshot);
        p.check(application.consentStatus === "approved" && application.applicantUid && p.millis(application.consentExpiresAt) > now() && p.millis(application.expiresAt) > now(), "failed-precondition", "A current applicant-authorized request is required.");
        p.requireReferenceAuthorization(authorizationSnapshot.data(), application, user, data, now());
        p.check(!existing.exists, "already-exists", "You already supplied this reference. Corrections must go through the dispute workflow.");
        tx.create(target, { ...data, applicationId, applicantUid: application.applicantUid, authorUid: user.uid, authorEmail: user.email, propertyAddress: authorizationSnapshot.data().propertyAddress, status: "pending", disputed: false, createdAt: date() });
        audit(tx, user.uid, "reference.submitted", referenceId);
      });
      return { id: referenceId, status: "pending" };
    },

    async listOwnReferences(request) {
      const user = p.authUser(request.auth), results = await db.collection("tenantReferences").where("applicantUid", "==", user.uid).limit(100).get();
      await log(user.uid, "own-references.read", user.uid, { count: results.size });
      return { references: results.docs.map((doc) => ({ ...p.referenceView(doc.id, doc.data()), authorUid: doc.data().authorUid, authorEmail: doc.data().authorEmail || null })) };
    },

    async createDispute(request) {
      const user = p.authUser(request.auth), referenceId = p.id(request.data?.referenceId), reason = p.text(request.data?.reason, "Dispute details", 10, 2000), disputeRef = db.collection("disputes").doc();
      await db.runTransaction(async (tx) => {
        const target = ref("tenantReferences", referenceId), reference = record(await tx.get(target));
        p.check(reference.applicantUid === user.uid, "permission-denied", "Only the person described can dispute this reference.");
        p.check(!reference.disputed, "already-exists", "An investigation is already open for this reference.");
        tx.create(disputeRef, { referenceId, applicantUid: user.uid, reason, status: "open", createdAt: date(), dueAt: date(now() + 30 * DAY) });
        tx.update(target, { disputed: true, disputeId: disputeRef.id, updatedAt: date() });
        audit(tx, user.uid, "reference.disputed", referenceId);
      });
      return { id: disputeRef.id, status: "open" };
    },

    async verifyLandlord(request) {
      const user = p.adminUser(request.auth), uid = p.id(request.data?.uid), status = request.data?.verified === true ? "verified" : "revoked";
      const evidenceNote = p.text(request.data?.evidenceNote, "Verification evidence record", 10, 1000), batch = db.batch();
      batch.set(ref("landlordVerifications", uid), { status, evidenceNote, verifiedBy: user.uid, updatedAt: date(), expiresAt: date(status === "verified" ? now() + 365 * DAY : now()) });
      audit(batch, user.uid, `landlord.${status}`, uid); await batch.commit();
      return { uid, status };
    },

    async authorizeReference(request) {
      const user = p.adminUser(request.auth), applicationId = p.id(request.data?.applicationId), authorUid = p.id(request.data?.authorUid), evidenceNote = p.text(request.data?.evidenceNote, "Tenancy evidence record", 10, 1000);
      const data = p.tenancy({ ...request.data, currentResident: false }, now()), propertyAddress = p.text(request.data?.propertyAddress, "Past rental address", 8, 300);
      const application = record(await ref("applications", applicationId).get());
      p.check(application.applicantUid && application.consentStatus === "approved" && p.millis(application.expiresAt) > now() && p.millis(application.consentExpiresAt) > now(), "failed-precondition", "The applicant must consent before reference verification.");
      p.check(authorUid !== application.applicantUid, "invalid-argument", "An applicant cannot provide their own landlord reference.");
      const target = ref("referenceAuthorizations", p.digest(applicationId, authorUid)), batch = db.batch();
      batch.set(target, { applicationId, authorUid, applicantUid: application.applicantUid, ...data, propertyAddress, evidenceNote, status: "verified", verifiedBy: user.uid, createdAt: date(), expiresAt: date(p.millis(application.expiresAt)) });
      audit(batch, user.uid, "reference.authorized", target.id); await batch.commit();
      return { id: target.id, status: "verified" };
    },

    async moderateTenantReference(request) {
      const user = p.adminUser(request.auth), referenceId = p.id(request.data?.referenceId), status = request.data?.approved === true ? "approved" : "rejected", reason = p.text(request.data?.reason, "Moderation reason", 10, 1000);
      const target = ref("tenantReferences", referenceId);
      await db.runTransaction(async (tx) => {
        const reference = record(await tx.get(target));
        p.check(!reference.disputed, "failed-precondition", "Resolve the open dispute before moderating this reference.");
        tx.update(target, { status, moderationReason: reason, moderatedBy: user.uid, updatedAt: date() });
        audit(tx, user.uid, `reference.${status}`, referenceId);
      });
      return { id: referenceId, status };
    },

    async resolveDispute(request) {
      const user = p.adminUser(request.auth), disputeId = p.id(request.data?.disputeId), resolution = request.data?.resolution;
      p.check(["remove", "uphold", "correct"].includes(resolution), "invalid-argument", "Choose remove, uphold or correct.");
      const notice = p.text(request.data?.notice, "Written investigation result", 20, 2000);
      await db.runTransaction(async (tx) => {
        const disputeRef = ref("disputes", disputeId), dispute = record(await tx.get(disputeRef)), target = ref("tenantReferences", dispute.referenceId), reference = record(await tx.get(target));
        p.check(dispute.status === "open" && reference.disputeId === disputeId, "failed-precondition", "This dispute is not open.");
        const changes = resolution === "correct" ? p.referenceInput({ ...request.data.correction, relationshipConfirmed: true }, now()) : {};
        tx.update(target, { ...changes, disputed: false, status: resolution === "remove" ? "removed" : "approved", disputeResolution: notice, updatedAt: date() });
        tx.update(disputeRef, { status: "resolved", resolution, notice, resolvedBy: user.uid, resolvedAt: date() });
        audit(tx, user.uid, `dispute.${resolution}`, disputeId);
      });
      // Written result is retained in the applicant's free own-reference view.
      return { id: disputeId, status: "resolved" };
    },

    async recordAdverseAction(request) {
      const user = p.authUser(request.auth); await verification(user);
      const applicationId = p.id(request.data?.applicationId), decision = request.data?.decision;
      p.check(["declined", "higher_deposit", "higher_rent", "cosigner"].includes(decision), "invalid-argument", "Choose a supported rental decision.");
      const application = record(await ref("applications", applicationId).get()); p.requireApplicationAccess(application, user.uid, now(), config.liveMode());
      const reportingCompany = config.reportingCompany?.();
      p.check(reportingCompany?.name && reportingCompany?.address && reportingCompany?.phone, "failed-precondition", "Configure reporting-company contact details before issuing decision notices.");
      const notice = { decision, applicationId, reportingCompany, text: "Your rental decision was based in whole or in part on a consumer report. The reporting company did not make this decision and cannot explain the reasons for it. You may dispute the accuracy or completeness of information and request a free copy from the reporting company within 60 days.", createdAt: date() };
      const target = db.collection("adverseActions").doc(), batch = db.batch();
      batch.create(target, { ...notice, applicantUid: application.applicantUid, landlordUid: user.uid }); audit(batch, user.uid, "adverse-action.created", applicationId); await batch.commit();
      return { id: target.id, notice: { ...notice, createdAt: now() } };
    },

    async listOwnNotices(request) {
      const user = p.authUser(request.auth), results = await db.collection("adverseActions").where("applicantUid", "==", user.uid).limit(100).get();
      return { notices: results.docs.map((doc) => { const { applicantUid, landlordUid, ...notice } = doc.data(); return { id: doc.id, ...notice, createdAt: p.millis(notice.createdAt) }; }) };
    },

    async listModerationQueue(request) {
      p.adminUser(request.auth);
      const [reviews, references, disputes, reports] = await Promise.all([
        db.collection("reviews").where("status", "==", "pending").limit(100).get(),
        db.collection("tenantReferences").where("status", "==", "pending").limit(100).get(),
        db.collection("disputes").where("status", "==", "open").limit(100).get(),
        db.collection("reviewReports").where("status", "==", "open").limit(100).get(),
      ]);
      return { reviews: reviews.docs.map((doc) => ({ id: doc.id, ...doc.data(), createdAt: p.millis(doc.data().createdAt) })), references: references.docs.map((doc) => ({ ...p.referenceView(doc.id, doc.data()), authorUid: doc.data().authorUid, applicantUid: doc.data().applicantUid })), disputes: disputes.docs.map((doc) => ({ id: doc.id, ...doc.data(), createdAt: p.millis(doc.data().createdAt), dueAt: p.millis(doc.data().dueAt) })), reports: reports.docs.map((doc) => ({ id: doc.id, ...doc.data(), createdAt: p.millis(doc.data().createdAt) })) };
    },
  };

  async function revokeByPaymentIntent(paymentIntentId, eventId) {
    if (!paymentIntentId) return;
    const matches = await db.collection("checkoutOrders").where("paymentIntentId", "==", paymentIntentId).limit(10).get();
    for (const snapshot of matches.docs) {
      await db.runTransaction(async (tx) => {
        const order = record(await tx.get(snapshot.ref));
        tx.update(snapshot.ref, { status: "revoked", revokedAt: date() });
        tx.update(ref("applications", order.applicationId), { paymentStatus: "revoked" });
        audit(tx, "stripe", "payment.revoked", order.applicationId, { eventId });
      });
    }
  }

  async function processStripeEvent(event) {
    const eventRef = ref("stripeEvents", event.id), existing = await eventRef.get();
    if (existing.exists) return { duplicate: true };
    p.check(event.livemode === config.liveMode(), "permission-denied", "Unexpected Stripe mode.");
    const stripe = stripeFactory(), object = event.data.object;
    if (["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) {
      // Retrieve Stripe's current authoritative state rather than trusting a browser redirect.
      const session = await stripe.checkout.sessions.retrieve(object.id, { expand: ["line_items.data.price", "payment_intent.latest_charge"] });
      if (session.payment_status !== "paid") { await eventRef.set({ type: event.type, processedAt: date(), outcome: "unpaid" }); return { received: true }; }
      const applicationId = p.id(session.metadata?.applicationId, "Application"), orderRef = ref("checkoutOrders", applicationId);
      const intent = typeof session.payment_intent === "object" ? session.payment_intent : await stripe.paymentIntents.retrieve(session.payment_intent, { expand: ["latest_charge"] });
      const charge = intent?.latest_charge;
      p.check(charge && typeof charge === "object", "failed-precondition", "The settled charge could not be verified.");
      const revoked = charge && typeof charge === "object" && (charge.refunded || charge.amount_refunded > 0 || charge.disputed);
      await db.runTransaction(async (tx) => {
        const [orderSnapshot, eventSnapshot] = await Promise.all([tx.get(orderRef), tx.get(eventRef)]);
        if (eventSnapshot.exists) return;
        const order = record(orderSnapshot, "Checkout order not found.");
        p.verifyPaidSession(session, order, config.liveMode());
        const status = order.status === "revoked" || revoked ? "revoked" : "paid";
        tx.update(orderRef, { status, paymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id || null, updatedAt: date() });
        tx.update(ref("applications", applicationId), { paymentStatus: status, paymentLiveMode: session.livemode, paidAt: date(), checkoutSessionId: session.id });
        tx.create(eventRef, { type: event.type, processedAt: date(), outcome: status }); audit(tx, "stripe", `payment.${status}`, applicationId, { eventId: event.id });
      });
    } else if (["charge.refunded", "charge.dispute.created", "charge.dispute.closed", "refund.created", "refund.updated"].includes(event.type)) {
      let paymentIntent = typeof object.payment_intent === "string" ? object.payment_intent : object.payment_intent?.id;
      if (!paymentIntent && object.charge) { const charge = await stripe.charges.retrieve(typeof object.charge === "string" ? object.charge : object.charge.id); paymentIntent = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id; }
      // Conservatively revoke on any refund or dispute; a new decision requires a new case.
      await revokeByPaymentIntent(paymentIntent, event.id);
      await eventRef.set({ type: event.type, processedAt: date(), outcome: "revocation_checked" });
    } else {
      await eventRef.set({ type: event.type, processedAt: date(), outcome: "ignored" });
    }
    return { received: true };
  }

  return { handlers, processStripeEvent };
}

module.exports = { createWorkflows, DAY };
