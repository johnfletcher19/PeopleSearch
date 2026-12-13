"use strict";

const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineString, defineSecret, defineBoolean } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const Stripe = require("stripe");
const { PolicyError, check } = require("./domain");
const { createWorkflows } = require("./workflows");
const { createStripeWebhook } = require("./webhook");

initializeApp();
setGlobalOptions({ region: "us-central1", maxInstances: 10, memory: "256MiB", timeoutSeconds: 60 });

const stripeKey = defineSecret("STRIPE_SECRET_KEY");
const webhookSecret = defineSecret("STRIPE_WEBHOOK_SECRET");
const priceId = defineString("STRIPE_PRICE_ID", { default: "", description: "One-time Stripe price ID. No client-supplied price is accepted." });
const appUrl = defineString("PUBLIC_APP_URL", { default: "", description: "HTTPS URL of the deployed app for Checkout redirects." });
const liveMode = defineBoolean("STRIPE_LIVE_MODE", { default: false, description: "Keep false until real payments have been explicitly configured and approved." });
const companyName = defineString("REPORTING_COMPANY_NAME", { default: "" });
const companyAddress = defineString("REPORTING_COMPANY_ADDRESS", { default: "" });
const companyPhone = defineString("REPORTING_COMPANY_PHONE", { default: "" });
const emulator = process.env.FUNCTIONS_EMULATOR === "true";

const workflows = createWorkflows({
  db: getFirestore(),
  stripeFactory: () => { const key = stripeKey.value(); check(key, "failed-precondition", "Payments are not configured yet."); return new Stripe(key); },
  config: { priceId: () => priceId.value(), appUrl: () => appUrl.value(), liveMode: () => liveMode.value(), emulator, reportingCompany: () => ({ name: companyName.value(), address: companyAddress.value(), phone: companyPhone.value() }) },
});

for (const [name, handler] of Object.entries(workflows.handlers)) {
  exports[name] = onCall({ enforceAppCheck: !emulator, ...(name === "createCheckoutSession" || name === "getScreeningPrice" ? { secrets: [stripeKey] } : {}) }, async (request) => {
    try { return await handler(request); }
    catch (error) {
      if (error instanceof PolicyError) throw new HttpsError(error.code, error.message);
      if (error instanceof HttpsError) throw error;
      // Do not log reviews, email addresses, report bodies, or payment credentials.
      logger.error("Callable failed", { callable: name, code: error.code || "internal" });
      throw new HttpsError("internal", "The request could not be completed. Please try again.");
    }
  });
}

exports.stripeWebhook = onRequest({ secrets: [stripeKey, webhookSecret], cors: false }, createStripeWebhook({
  stripeFactory: () => new Stripe(stripeKey.value()), signingSecret: () => webhookSecret.value(),
  processEvent: workflows.processStripeEvent, onError: (details) => logger.error("Stripe processing failed", details),
}));
