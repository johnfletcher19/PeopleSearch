"use strict";

function createStripeWebhook({ stripeFactory, signingSecret, processEvent, onError = () => {} }) {
  return async (request, response) => {
    response.set("Cache-Control", "no-store");
    if (request.method !== "POST") { response.set("Allow", "POST"); response.status(405).send("POST required."); return; }
    let event;
    try {
      // The original bytes are essential: parsed or reserialized JSON is not equivalent.
      event = stripeFactory().webhooks.constructEvent(request.rawBody, request.headers["stripe-signature"], signingSecret());
    } catch { response.status(400).send("Invalid webhook signature."); return; }
    try { await processEvent(event); response.status(200).json({ received: true }); }
    catch (error) { onError({ eventId: event.id, code: error.code || "internal" }); response.status(500).send("Webhook processing failed."); }
  };
}

module.exports = { createStripeWebhook };
