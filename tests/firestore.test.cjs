"use strict";
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const enabled = !!process.env.FIRESTORE_EMULATOR_HOST;
let env, rules, sdk;
before(async () => {
  if (!enabled) return;
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST)) throw new Error("Rules tests require a local Firestore emulator.");
  rules = require("@firebase/rules-unit-testing"); sdk = require("firebase/firestore");
  env = await rules.initializeTestEnvironment({ projectId: "demo-rental-lens", firestore: { rules: fs.readFileSync(path.join(__dirname, "../firestore.rules"), "utf8") } });
});
beforeEach(async () => { if (env) await env.clearFirestore(); });
after(async () => { if (env) await env.cleanup(); });
const run = (name, fn) => test(name, { skip: !enabled && "Run with the local Firestore emulator; never a production project." }, fn);

run("public directory reads succeed while all client property writes fail", async () => {
  await env.withSecurityRulesDisabled(async (context) => sdk.setDoc(sdk.doc(context.firestore(), "properties/p1"), { name: "Public property", reviewCount: 1 }));
  const anonymous = env.unauthenticatedContext().firestore();
  await rules.assertSucceeds(sdk.getDocs(sdk.collection(anonymous, "properties")));
  await rules.assertFails(sdk.setDoc(sdk.doc(anonymous, "properties/injected"), { name: "Fake" }));
});

run("raw review text and tenant records cannot be read even by self-declared contributors/admin clients", async () => {
  const privateCollections = ["reviews", "reviews_re", "tenantReferences", "applications", "reviewAccess", "landlordVerifications", "referenceAuthorizations", "checkoutOrders", "auditLog", "disputes"];
  await env.withSecurityRulesDisabled(async (context) => Promise.all(privateCollections.map((name) => sdk.setDoc(sdk.doc(context.firestore(), `${name}/record`), { authorUid: "u1", applicantUid: "u1", status: "published", summary: "PRIVATE" }))));
  for (const claims of [{}, { admin: true, contributed: true, paid: true }]) {
    const client = env.authenticatedContext("u1", { email: "person@example.com", email_verified: true, ...claims }).firestore();
    for (const name of privateCollections) {
      await rules.assertFails(sdk.getDoc(sdk.doc(client, `${name}/record`)));
      await rules.assertFails(sdk.getDocs(sdk.collection(client, name)));
      await rules.assertFails(sdk.setDoc(sdk.doc(client, `${name}/forged`), { approvedCount: 1, status: "paid" }));
    }
  }
});

run("profile creation is self-only, identity-bound and cannot mint privileges", async () => {
  const client = env.authenticatedContext("u1", { email: "person@example.com" }).firestore();
  const profile = { displayName: "Person", role: "tenant", email: "person@example.com", createdAt: sdk.serverTimestamp() };
  await rules.assertSucceeds(sdk.setDoc(sdk.doc(client, "users/u1"), profile));
  await rules.assertFails(sdk.setDoc(sdk.doc(client, "users/u2"), profile));
  await rules.assertFails(sdk.updateDoc(sdk.doc(client, "users/u1"), { admin: true, paid: true }));
  await rules.assertFails(sdk.getDocs(sdk.collection(client, "users")));
  await rules.assertSucceeds(sdk.updateDoc(sdk.doc(client, "users/u1"), { displayName: "Updated", role: "landlord" }));
});

run("legacy profiles remain own-readable without exposing users listing or privilege updates", async () => {
  await env.withSecurityRulesDisabled(async (context) => sdk.setDoc(sdk.doc(context.firestore(), "users/legacy"), { firstName: "Old", lastName: "Account", email: "old@example.com", role: "landlord", paid: true }));
  const client = env.authenticatedContext("legacy", { email: "old@example.com" }).firestore();
  await rules.assertSucceeds(sdk.getDoc(sdk.doc(client, "users/legacy")));
  await rules.assertFails(sdk.updateDoc(sdk.doc(client, "users/legacy"), { paid: false }));
  await rules.assertFails(sdk.getDoc(sdk.doc(env.authenticatedContext("other").firestore(), "users/legacy")));
});
