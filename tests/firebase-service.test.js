import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { firebaseConfig, runtimeConfig } from "../src/firebase-config.js";

// Replace only external module loading so the production adapter can run against
// deterministic SDK doubles without network requests or real accounts/payments.
const originalSource = readFileSync(new URL("../src/firebase-service.js", import.meta.url), "utf8");
const isolatedSource = originalSource
  .replace('import { firebaseConfig, runtimeConfig } from "./firebase-config.js";', "const { firebaseConfig, runtimeConfig } = __config;")
  .replace(/import\(`\$\{FIREBASE_CDN\}\/(firebase-[\w-]+\.js)`\)/g, 'Promise.resolve(__sdk["$1"])')
  .replace("export function createService()", "function createService()");

function harness(options = {}) {
  const events = { imports: [], operations: [], calls: [], reads: [], writes: [], emulators: [], tokens: 0 };
  const auth = { currentUser: null };
  const documents = new Map();
  const apps = [];
  const observers = new Set();
  const broadcast = () => { for (const observer of observers) observer(auth.currentUser); };
  const account = {
    uid: "test-user", email: "member@example.com", displayName: "Member", emailVerified: false,
    async getIdToken(force) { events.forceRefresh = force; return "auth-token"; },
  };
  const sdk = {
    "firebase-app.js": {
      getApps: () => apps,
      initializeApp: (config, name) => { events.operations.push("app"); const app = { config, name }; apps.push(app); return app; },
    },
    "firebase-auth.js": {
      getAuth: () => { events.operations.push("auth"); return auth; },
      getIdTokenResult: async () => ({ claims: options.claims || {} }),
      onAuthStateChanged: (instance, observer) => { observers.add(observer); queueMicrotask(() => observer(auth.currentUser)); return () => observers.delete(observer); },
      signInWithEmailAndPassword: async () => { auth.currentUser = account; broadcast(); return { user: account }; },
      createUserWithEmailAndPassword: async () => { auth.currentUser = account; broadcast(); return { user: account }; },
      updateProfile: async (user, data) => { Object.assign(user, data); },
      sendEmailVerification: async () => { events.verification = true; },
      signOut: async () => { auth.currentUser = null; broadcast(); },
      sendPasswordResetEmail: async (instance, email) => { events.reset = email; },
      reload: async (user) => { user.emailVerified = true; },
      connectAuthEmulator: (instance, url) => { events.emulators.push(["auth", url]); },
    },
    "firebase-firestore.js": {
      getFirestore: () => { events.operations.push("firestore"); return {}; },
      doc: (db, name, id) => `${name}/${id}`,
      getDoc: async (path) => { events.reads.push(path); return { exists: () => documents.has(path), data: () => documents.get(path) }; },
      setDoc: async (path, value) => { documents.set(path, value); events.writes.push([path, value]); },
      serverTimestamp: () => "server-timestamp",
      collection: (db, name) => name,
      limit: (count) => ({ count }),
      query: (path, limit) => ({ path, limit }),
      getDocs: async (query) => { events.reads.push(query.path); return { docs: [{ id: "property-id", data: () => ({ id: "untrusted-id", name: "Oak House" }) }] }; },
      connectFirestoreEmulator: (instance, host, port) => { events.emulators.push(["firestore", host, port]); },
    },
    "firebase-functions.js": {
      getFunctions: (app, region) => { events.operations.push("functions"); assert.equal(region, "us-central1"); return {}; },
      httpsCallable: (instance, name) => async (data) => {
        events.calls.push([name, data]);
        if (options.callError) throw options.callError;
        return { data: { ok: true, name } };
      },
      connectFunctionsEmulator: (instance, host, port) => { events.emulators.push(["functions", host, port]); },
    },
    "firebase-app-check.js": {
      ReCaptchaEnterpriseProvider: class {
        constructor(key) { events.siteKey = key; }
      },
      initializeAppCheck: (app, config) => {
        events.operations.push("app-check");
        events.autoRefresh = config.isTokenAutoRefreshEnabled;
        if (options.initializationError) throw new Error("Invalid provider");
        return {};
      },
      getToken: async (appCheck, force) => {
        assert.equal(force, false);
        events.tokens += 1;
        if (options.tokenError) throw new Error("No verification token");
        return { token: options.token === undefined ? "app-check-token" : options.token };
      },
    },
  };
  const context = {
    console, queueMicrotask, URLSearchParams,
    location: { hostname: options.hostname || "example.com", search: options.search || "" },
    __config: { firebaseConfig, runtimeConfig: { ...runtimeConfig, ...options.config } },
    __sdk: new Proxy(sdk, { get(target, key) { events.imports.push(key); return target[key]; } }),
  };
  vm.runInNewContext(`${isolatedSource}\nglobalThis.__factory = createService;`, context);
  return { createService: context.__factory, events, apps, documents };
}

test("preview configuration leaves authentication available and never sends private calls", async () => {
  const h = harness();
  assert.equal(h.events.imports.length, 0, "Importing the adapter alone cannot load Firebase");
  const service = await h.createService();
  const session = await service.signUp({ name: "Member", email: "member@example.com", password: "long-password", role: "landlord" });
  assert.equal(session.role, "landlord");
  assert.equal(session.emailVerified, false);
  assert.equal(h.events.writes[0][0], "users/test-user");
  assert.equal(h.events.writes[0][1].createdAt, "server-timestamp");
  for (const method of ["getReviewAccess", "getPropertyReviews", "getTenantHistory", "createCheckoutSession", "submitTenantReference"]) {
    await assert.rejects(service[method]({ applicationId: "case-id", propertyId: "property-id" }), /not configured yet/);
  }
  assert.equal(h.events.calls.length, 0);
  assert.ok(h.events.reads.every((path) => path === "users/test-user"));
});

test("missing App Check configuration denies private calls while public properties remain readable", async () => {
  const h = harness({ config: { productionReady: true, recaptchaEnterpriseSiteKey: "" } });
  const service = await h.createService();
  const properties = await service.listProperties();
  assert.equal(properties[0].id, "property-id");
  await assert.rejects(service.getTenantHistory({ applicationId: "case-id" }), /Site verification is not configured/);
  assert.deepEqual(h.events.reads, ["properties"]);
  assert.equal(h.events.calls.length, 0);
});

test("App Check initializes before Firebase services and requires a token before callable requests", async () => {
  const h = harness({ config: { productionReady: true, recaptchaEnterpriseSiteKey: "public-site-key" } });
  const service = await h.createService();
  assert.equal(h.events.siteKey, "public-site-key");
  assert.equal(h.events.autoRefresh, true);
  assert.ok(h.events.operations.indexOf("app-check") < h.events.operations.indexOf("auth"));
  assert.ok(h.events.operations.indexOf("app-check") < h.events.operations.indexOf("firestore"));
  const result = await service.getPropertyReviews({ propertyId: "property-id", sort: "recent" });
  assert.equal(result.name, "getPropertyReviews");
  assert.equal(h.events.tokens, 1);
  assert.equal(h.events.calls.length, 1);
  assert.equal(h.events.reads.length, 0, "Review content must come from callables only");
});

test("failed provider initialization, failed attestation, and empty tokens never reach the backend", async () => {
  for (const failure of [{ initializationError: true }, { tokenError: true }, { token: "" }]) {
    const h = harness({ ...failure, config: { productionReady: true, recaptchaEnterpriseSiteKey: "public-site-key" } });
    const service = await h.createService();
    await assert.rejects(service.getTenantHistory({ applicationId: "case-id" }), /verification|verify/);
    assert.equal(h.events.calls.length, 0);
    assert.equal(h.events.reads.length, 0);
  }
});

test("emulators require an explicit localhost URL and always use a demo project", async () => {
  const local = harness({ hostname: "localhost", search: "?emulator=1" });
  const localService = await local.createService();
  assert.equal(localService.emulator, true);
  assert.equal(local.apps[0].config.projectId, "demo-rental-lens");
  assert.equal(local.apps[0].name, "rentremark-emulator");
  assert.equal(local.events.emulators.length, 3);
  await localService.getReviewAccess();
  assert.equal(local.events.calls.length, 1);
  assert.equal(local.events.tokens, 0);
  for (const options of [{ hostname: "localhost" }, { hostname: "example.com", search: "?emulator=1" }]) {
    const remote = harness(options);
    const service = await remote.createService();
    assert.equal(service.emulator, false);
    assert.equal(remote.apps[0].config.projectId, "peoplesearch-7275b");
    assert.equal(remote.events.emulators.length, 0);
    await assert.rejects(service.getReviewAccess(), /not configured/);
    assert.equal(remote.events.calls.length, 0);
  }
});

test("backend access denials never trigger direct private Firestore reads", async () => {
  const h = harness({ hostname: "localhost", search: "?emulator=1", callError: { code: "functions/permission-denied", message: "Active applicant consent is required." } });
  const service = await h.createService();
  await assert.rejects(service.getTenantHistory({ applicationId: "case-id" }), /Active applicant consent/);
  assert.equal(h.events.calls.length, 1);
  assert.equal(h.events.reads.length, 0);
});

test("staff access comes exclusively from the authenticated admin claim", async () => {
  for (const [claims, expected] of [[{}, false], [{ admin: "true" }, false], [{ admin: true }, true]]) {
    const h = harness({ claims });
    h.documents.set("users/test-user", { displayName: "Member", role: "landlord", admin: true });
    const service = await h.createService();
    const session = await service.signIn({ email: "member@example.com", password: "password" });
    assert.equal(session.admin, expected);
  }
});

test("an overlong signup name is rejected before creating an authentication account", async () => {
  const h = harness();
  const service = await h.createService();
  await assert.rejects(service.signUp({ name: "A".repeat(101), email: "member@example.com", password: "long-password", role: "tenant" }), /100 characters/);
  assert.equal(await service.getSession(), null);
  assert.equal(h.events.writes.length, 0);
});
