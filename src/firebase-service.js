import { firebaseConfig, runtimeConfig } from "./firebase-config.js";

// Keep the original project's SDK version pinned. Demo mode does not load it.
const FIREBASE_CDN = "https://www.gstatic.com/firebasejs/11.6.0";
let servicePromise;

function friendlyError(error, fallback = "Something went wrong. Please try again.") {
  const code = typeof error?.code === "string" ? error.code : "";
  const messages = {
    "auth/invalid-credential": "The email or password is incorrect.",
    "auth/invalid-login-credentials": "The email or password is incorrect.",
    "auth/wrong-password": "The email or password is incorrect.",
    "auth/user-not-found": "The email or password is incorrect.",
    "auth/invalid-email": "Enter a valid email address.",
    "auth/email-already-in-use": "An account already uses this email. Please sign in.",
    "auth/weak-password": "Choose a stronger password with at least six characters.",
    "auth/missing-password": "Enter your password.",
    "auth/too-many-requests": "Too many attempts. Please wait before trying again.",
    "auth/network-request-failed": "The connection failed. Check your internet connection and try again.",
    "auth/user-disabled": "This account is unavailable. Please contact the site administrator.",
    "auth/unauthorized-domain": "Sign-in is not enabled for this site address yet.",
    "auth/operation-not-allowed": "Email sign-in has not been enabled for this project yet.",
    "auth/invalid-api-key": "The site's Firebase configuration needs to be checked.",
    "functions/unauthenticated": "Please sign in again to continue.",
    "functions/unavailable": "The service is temporarily unavailable. Please try again later.",
    "functions/deadline-exceeded": "The request timed out. Please try again.",
    "functions/internal": "The service could not complete this request. Please try again later.",
    "functions/not-found": "The requested information or service could not be found.",
    "permission-denied": "You do not have access to this information.",
    "unavailable": "The connection failed. Please try again later.",
    "failed-precondition": "This service needs to be configured before it can be used.",
  };
  const isCallableMessage = code.startsWith("functions/")
    && !["functions/internal", "functions/unknown", "functions/unavailable"].includes(code);
  const message = messages[code]
    || (isCallableMessage && typeof error.message === "string" ? error.message : fallback);
  const result = new Error(message);
  if (code) result.code = code;
  return result;
}

function requiredText(value, label, maxLength = 120) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > maxLength) {
    throw new Error(`${label} is required and must be no longer than ${maxLength} characters.`);
  }
  return text;
}

function shouldUseEmulators() {
  const { hostname, search } = globalThis.location;
  const isLocal = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname);
  return isLocal && new URLSearchParams(search).get("emulator") === "1";
}

async function initializeService() {
  let appSdk;
  let authSdk;
  let firestoreSdk;
  let functionsSdk;
  try {
    [appSdk, authSdk, firestoreSdk, functionsSdk] = await Promise.all([
      import(`${FIREBASE_CDN}/firebase-app.js`),
      import(`${FIREBASE_CDN}/firebase-auth.js`),
      import(`${FIREBASE_CDN}/firebase-firestore.js`),
      import(`${FIREBASE_CDN}/firebase-functions.js`),
    ]);
  } catch {
    throw new Error("Unable to load the sign-in service. Check your connection and reload the page.");
  }

  const emulator = shouldUseEmulators();
  const appName = emulator ? "rentremark-emulator" : "rentremark-web";
  // Demo Firebase projects cannot accidentally reach the live project's data.
  const selectedConfig = emulator ? {
    projectId: runtimeConfig.emulatorProjectId,
    apiKey: `${runtimeConfig.emulatorProjectId}-api-key`,
    authDomain: `${runtimeConfig.emulatorProjectId}.firebaseapp.com`,
    appId: `${runtimeConfig.emulatorProjectId}-web`,
  } : firebaseConfig;
  const existingApp = appSdk.getApps().find((candidate) => candidate.name === appName);
  const app = existingApp || appSdk.initializeApp(selectedConfig, appName);
  let appCheckSdk;
  let appCheck;
  // Initialize App Check before accessing Firebase services, as Firebase requires.
  // A missing/failed provider keeps public browsing available and private calls closed.
  if (!emulator && runtimeConfig.recaptchaEnterpriseSiteKey.trim()) {
    try {
      appCheckSdk = await import(`${FIREBASE_CDN}/firebase-app-check.js`);
      appCheck = appCheckSdk.initializeAppCheck(app, {
        provider: new appCheckSdk.ReCaptchaEnterpriseProvider(runtimeConfig.recaptchaEnterpriseSiteKey),
        isTokenAutoRefreshEnabled: true,
      });
    } catch {
      appCheck = null;
    }
  }
  const auth = authSdk.getAuth(app);
  const db = firestoreSdk.getFirestore(app);
  const functions = functionsSdk.getFunctions(app, runtimeConfig.functionsRegion);

  // An explicit local URL is required; failures never fall back to production.
  if (emulator && !existingApp) {
    authSdk.connectAuthEmulator(auth, "http://127.0.0.1:9099");
    firestoreSdk.connectFirestoreEmulator(db, "127.0.0.1", 8080);
    functionsSdk.connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  }

  const listeners = new Set();
  const callables = new Map();
  let revision = 0;
  let hasResolvedSession = false;
  let cachedSession = null;
  let cachedSessionError = null;
  let pendingSession = Promise.resolve(null);
  let resolveInitialAuth;
  const initialAuth = new Promise((resolve) => { resolveInitialAuth = resolve; });

  async function readSession(user) {
    if (!user) return null;
    const tokenResult = await authSdk.getIdTokenResult(user);
    // Never list users: only the currently authenticated user's profile is read.
    const snapshot = await firestoreSdk.getDoc(firestoreSdk.doc(db, "users", user.uid));
    const profile = snapshot.exists() ? snapshot.data() : {};
    const legacyName = [profile.firstName, profile.lastName].filter(Boolean).join(" ");
    return {
      uid: user.uid,
      email: user.email || "",
      name: profile.displayName || legacyName || user.displayName || "Member",
      // This is a UI preference. The backend verifies privileged operations.
      role: profile.role === "landlord" ? "landlord" : "tenant",
      emailVerified: user.emailVerified === true,
      admin: tokenResult.claims.admin === true,
    };
  }

  function notifyListener(listener, session, error) {
    queueMicrotask(() => {
      if (!listeners.has(listener)) return;
      try {
        listener(session, error);
      } catch {
        console.error("A sign-in state listener could not finish.");
      }
    });
  }

  function synchronizeSession(user) {
    const requestedRevision = ++revision;
    hasResolvedSession = false;
    const next = readSession(user).then((session) => {
      if (requestedRevision === revision) {
        hasResolvedSession = true;
        cachedSession = session;
        cachedSessionError = null;
        for (const listener of listeners) notifyListener(listener, session, null);
      }
      return session;
    }).catch((error) => {
      const safeError = friendlyError(error, "Your profile could not be loaded. Please try signing in again.");
      if (requestedRevision === revision) {
        hasResolvedSession = true;
        cachedSession = null;
        cachedSessionError = safeError;
        for (const listener of listeners) notifyListener(listener, null, safeError);
      }
      throw safeError;
    });
    pendingSession = next;
    // The observer does not await the promise; callers still receive its error.
    next.catch(() => {});
    resolveInitialAuth();
    return next;
  }

  authSdk.onAuthStateChanged(auth, (user) => { synchronizeSession(user); }, (error) => {
    revision += 1;
    hasResolvedSession = true;
    cachedSession = null;
    cachedSessionError = friendlyError(error, "Sign-in status could not be loaded. Please reload the page.");
    pendingSession = Promise.reject(cachedSessionError);
    pendingSession.catch(() => {});
    resolveInitialAuth();
    for (const listener of listeners) notifyListener(listener, null, cachedSessionError);
  });

  async function getSession() {
    await initialAuth;
    // Ignore a profile request overtaken by sign-out or another auth change.
    for (;;) {
      const current = pendingSession;
      try {
        const session = await current;
        if (current === pendingSession) return session;
      } catch (error) {
        if (current === pendingSession) throw error;
      }
    }
  }

  async function currentUser() {
    await initialAuth;
    if (!auth.currentUser) throw new Error("Please sign in to continue.");
    return auth.currentUser;
  }

  async function callable(name, data = {}) {
    if (!emulator) {
      // This readiness switch prevents contacting the legacy production backend
      // before the new rules/functions are deployed. The server still enforces access.
      if (!runtimeConfig.productionReady) {
        throw new Error("The live service is not configured yet. Use the preview or try again later.");
      }
      if (!appCheck || !appCheckSdk) {
        throw new Error("Site verification is not configured yet. Please try again later.");
      }
      try {
        const token = await appCheckSdk.getToken(appCheck, false);
        if (!token || typeof token.token !== "string" || !token.token) throw new Error("Missing verification token.");
      } catch {
        throw new Error("We could not verify this session. Reload the page and try again.");
      }
      // httpsCallable automatically attaches the App Check and Firebase Auth tokens.
    }
    try {
      if (!callables.has(name)) callables.set(name, functionsSdk.httpsCallable(functions, name));
      const result = await callables.get(name)(data);
      if (!result || !result.data || typeof result.data !== "object" || Array.isArray(result.data)) {
        throw new Error("The service returned an unexpected response. Please try again.");
      }
      return result.data;
    } catch (error) {
      throw friendlyError(error, "The request could not be completed. Please try again.");
    }
  }

  return Object.freeze({
    emulator,
    productionReady: runtimeConfig.productionReady,
    onAuthChange(callback) {
      if (typeof callback !== "function") throw new Error("A sign-in callback is required.");
      listeners.add(callback);
      if (hasResolvedSession) notifyListener(callback, cachedSession, cachedSessionError);
      return () => listeners.delete(callback);
    },
    getSession,
    async signIn({ email, password }) {
      try {
        const credential = await authSdk.signInWithEmailAndPassword(auth, requiredText(email, "Email", 320), password);
        return await synchronizeSession(credential.user);
      } catch (error) {
        throw friendlyError(error, "Sign-in failed. Please try again.");
      }
    },
    async signUp({ name, email, password, role }) {
      const displayName = requiredText(name, "Name", 100);
      const address = requiredText(email, "Email", 320);
      if (!["tenant", "landlord"].includes(role)) throw new Error("Choose tenant or landlord to continue.");
      if (typeof password !== "string" || password.length < 6) throw new Error("Use a password with at least six characters.");
      try {
        const credential = await authSdk.createUserWithEmailAndPassword(auth, address, password);
        await authSdk.updateProfile(credential.user, { displayName });
        await firestoreSdk.setDoc(firestoreSdk.doc(db, "users", credential.user.uid), {
          displayName,
          email: credential.user.email,
          role,
          createdAt: firestoreSdk.serverTimestamp(),
        });
        await authSdk.sendEmailVerification(credential.user);
        return await synchronizeSession(credential.user);
      } catch (error) {
        throw friendlyError(error, "Account setup could not be completed. Please try signing in or request a password reset.");
      }
    },
    async signOut() {
      try {
        await authSdk.signOut(auth);
        await synchronizeSession(null);
      } catch (error) {
        throw friendlyError(error, "Sign-out failed. Please try again.");
      }
    },
    async resetPassword(email) {
      try {
        await authSdk.sendPasswordResetEmail(auth, requiredText(email, "Email", 320));
      } catch (error) {
        throw friendlyError(error, "The password reset could not be requested. Please try again.");
      }
    },
    async resendVerification() {
      try {
        const user = await currentUser();
        if (!user.emailVerified) await authSdk.sendEmailVerification(user);
      } catch (error) {
        throw friendlyError(error, "The verification email could not be sent. Please try again.");
      }
    },
    async refreshSession() {
      try {
        const user = await currentUser();
        await authSdk.reload(user);
        await user.getIdToken(true);
        return await synchronizeSession(user);
      } catch (error) {
        throw friendlyError(error, "Your sign-in status could not be refreshed. Please try signing in again.");
      }
    },
    async listProperties() {
      try {
        const propertiesQuery = firestoreSdk.query(firestoreSdk.collection(db, "properties"), firestoreSdk.limit(100));
        const snapshot = await firestoreSdk.getDocs(propertiesQuery);
        return snapshot.docs.map((document) => ({ ...document.data(), id: document.id }));
      } catch (error) {
        throw friendlyError(error, "Properties could not be loaded. Please try again later.");
      }
    },
    getReviewAccess: () => callable("getReviewAccess"),
    getPropertyReviews: (data) => callable("getPropertyReviews", data),
    submitReview: (data) => callable("submitReview", data),
    listOwnReviews: () => callable("listOwnReviews"),
    listApplications: () => callable("listApplications"),
    createApplication: (data) => callable("createApplication", data),
    grantConsent: (data) => callable("grantConsent", data),
    getScreeningPrice: () => callable("getScreeningPrice"),
    createCheckoutSession: (data) => callable("createCheckoutSession", data),
    getTenantHistory: (data) => callable("getTenantHistory", data),
    submitTenantReference: (data) => callable("submitTenantReference", data),
    listOwnReferences: () => callable("listOwnReferences"),
    listOwnNotices: () => callable("listOwnNotices"),
    recordAdverseAction: (data) => callable("recordAdverseAction", data),
    createDispute: (data) => callable("createDispute", data),
    reportReview: (data) => callable("reportReview", data),
    listModerationQueue: () => callable("listModerationQueue"),
    moderateReview: (data) => callable("moderateReview", data),
    moderateTenantReference: (data) => callable("moderateTenantReference", data),
    verifyLandlord: (data) => callable("verifyLandlord", data),
    authorizeReference: (data) => callable("authorizeReference", data),
    resolveDispute: (data) => callable("resolveDispute", data),
  });
}

export function createService() {
  if (!servicePromise) {
    servicePromise = initializeService().catch((error) => {
      servicePromise = undefined;
      throw friendlyError(error, "The sign-in service could not be initialized. Please reload the page.");
    });
  }
  return servicePromise;
}
