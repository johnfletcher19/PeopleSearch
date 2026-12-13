// Firebase web configuration is public project identification, not an admin key.
// Secrets such as Stripe keys belong only in Cloud Functions secret storage.
export const firebaseConfig = Object.freeze({
  apiKey: "AIzaSyCkQZevKbMy_59bCHL8vNa-hiQVMqUUZCc",
  authDomain: "peoplesearch-7275b.firebaseapp.com",
  projectId: "peoplesearch-7275b",
  storageBucket: "peoplesearch-7275b.appspot.com",
  messagingSenderId: "864963064440",
  appId: "1:864963064440:web:03f9d767b1da3e9279338d",
});

export const runtimeConfig = Object.freeze({
  functionsRegion: "us-central1",
  emulatorProjectId: "demo-rental-lens",
  // Public score-based reCAPTCHA Enterprise site key registered in App Check.
  // See https://firebase.google.com/docs/app-check/web/recaptcha-enterprise-provider
  recaptchaEnterpriseSiteKey: "",
  // Set true only after deploying and verifying the new rules and callables.
  productionReady: false,
});
