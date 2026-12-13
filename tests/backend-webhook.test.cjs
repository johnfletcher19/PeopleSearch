"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const path = require("node:path");
const functionsRequire = createRequire(path.join(__dirname, "../functions/package.json"));
const Stripe = functionsRequire("stripe");
const { createStripeWebhook } = require("../functions/src/webhook");
const stripe = new Stripe("sk_test_unit_test_only"), secret = "whsec_unit_test_only";
const payload = JSON.stringify({ id: "evt_signature_test", livemode: false, type: "checkout.session.completed", data: { object: { id: "cs_test" } } });
function response() { return { headers: {}, statusCode: null, body: null, set(key, value) { this.headers[key] = value; return this; }, status(code) { this.statusCode = code; return this; }, send(body) { this.body = body; return this; }, json(body) { this.body = body; return this; } }; }
const request = (body = payload, signature = stripe.webhooks.generateTestHeaderString({ payload, secret })) => ({ method: "POST", rawBody: Buffer.from(body), headers: { "stripe-signature": signature } });

test("actual Stripe signature accepts original bytes before invoking settlement", async () => {
  const received = [], handler = createStripeWebhook({ stripeFactory: () => stripe, signingSecret: () => secret, processEvent: async (event) => received.push(event) });
  const result = response(); await handler(request(), result);
  assert.equal(result.statusCode, 200); assert.equal(received[0].id, "evt_signature_test"); assert.equal(result.headers["Cache-Control"], "no-store");
});

test("tampered, missing and stale Stripe signatures never invoke settlement", async () => {
  let calls = 0;
  const handler = createStripeWebhook({ stripeFactory: () => stripe, signingSecret: () => secret, processEvent: async () => { calls += 1; } });
  const attempts = [request(payload.replace("cs_test", "cs_attacker")), request(payload, undefined), request(payload, stripe.webhooks.generateTestHeaderString({ payload, secret, timestamp: Math.floor(Date.now() / 1000) - 3600 }))];
  // Explicitly remove the header; undefined at a default argument would otherwise regenerate it.
  delete attempts[1].headers["stripe-signature"];
  for (const attempt of attempts) { const result = response(); await handler(attempt, result); assert.equal(result.statusCode, 400); }
  assert.equal(calls, 0);
});

test("non-POST requests are rejected without touching Stripe", async () => {
  const handler = createStripeWebhook({ stripeFactory: () => { throw new Error("must not be called"); }, signingSecret: () => secret, processEvent: async () => {} });
  const result = response(); await handler({ method: "GET" }, result);
  assert.equal(result.statusCode, 405); assert.equal(result.headers.Allow, "POST");
});

test("settlement failures request a Stripe retry and log only event ID/code", async () => {
  const logged = [], handler = createStripeWebhook({ stripeFactory: () => stripe, signingSecret: () => secret, processEvent: async () => { throw Object.assign(new Error("sensitive diagnostic"), { code: "unavailable" }); }, onError: (details) => logged.push(details) });
  const result = response(); await handler(request(), result);
  assert.equal(result.statusCode, 500); assert.deepEqual(logged, [{ eventId: "evt_signature_test", code: "unavailable" }]);
});
