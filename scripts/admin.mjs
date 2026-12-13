#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const requireFunctions = createRequire(new URL("../functions/package.json", import.meta.url));
const DEFAULT_PROJECT = "demo-rental-lens";
const metadataFields = new Set(["id", "name", "address", "city", "state", "zip", "neighborhood", "image", "description", "amenities", "landlord", "leasing", "maintenance", "propertyType", "units", "minRent", "maxRent"]);
const textLimits = { name: 160, address: 300, city: 120, state: 60, zip: 20, neighborhood: 120, image: 2000, description: 2000, landlord: 160, leasing: 160, maintenance: 160, propertyType: 80 };

export function parseArguments(args) {
  const [command, ...rest] = args, options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index];
    if (key === "--production" || key === "--remove") options[key.slice(2)] = true;
    else if (["--project", "--file", "--uid"].includes(key) && rest[index + 1] && !rest[index + 1].startsWith("--")) options[key.slice(2)] = rest[++index];
    else throw new Error(`Unknown or incomplete argument: ${key}`);
  }
  if (!["properties", "set-admin", "help", "--help"].includes(command)) throw new Error("Choose properties, set-admin, or help.");
  options.project = options.project || DEFAULT_PROJECT;
  if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(options.project)) throw new Error("Invalid Firebase project ID.");
  const demo = options.project.startsWith("demo-");
  if (!demo && (!options.production || !options.project || !rest.includes("--project"))) throw new Error("A live project requires both --project PROJECT_ID and --production. No cloud changes were made.");
  if (demo && options.production) throw new Error("--production cannot be combined with a demo project.");
  return { command, options, demo };
}

export function validateProperties(input) {
  const records = Array.isArray(input) ? input : [input], ids = new Set();
  if (!records.length || records.length > 100) throw new Error("Provide between 1 and 100 public property records.");
  return records.map((record) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("Each property must be an object.");
    const unsupported = Object.keys(record).filter((key) => !metadataFields.has(key));
    if (unsupported.length) throw new Error(`Unsupported public property fields: ${unsupported.join(", ")}. Review content, tenant details and aggregate ratings must not be imported.`);
    if (typeof record.id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(record.id) || ids.has(record.id)) throw new Error("Every property needs a unique ID containing letters, numbers, underscores or hyphens.");
    ids.add(record.id);
    for (const required of ["name", "address", "city", "state"]) if (typeof record[required] !== "string" || !record[required].trim()) throw new Error(`Property ${record.id} is missing ${required}.`);
    const clean = { id: record.id };
    for (const [key, maximum] of Object.entries(textLimits)) {
      if (record[key] === undefined) continue;
      if (typeof record[key] !== "string" || record[key].trim().length > maximum || /[\u0000-\u001f]/.test(record[key])) throw new Error(`Property ${record.id}: ${key} must be a plain string of at most ${maximum} characters.`);
      clean[key] = record[key].trim();
    }
    if (clean.image) { const image = new URL(clean.image); if (image.protocol !== "https:" || image.username || image.password) throw new Error("Property image URLs must use public HTTPS without credentials."); }
    if (record.amenities !== undefined) {
      if (!Array.isArray(record.amenities) || record.amenities.length > 30 || record.amenities.some((item) => typeof item !== "string" || !item.trim() || item.length > 80)) throw new Error("Amenities must be an array of at most 30 short public labels.");
      clean.amenities = record.amenities.map((item) => item.trim());
    }
    for (const key of ["units", "minRent", "maxRent"]) {
      if (record[key] === undefined) continue;
      if (!Number.isFinite(record[key]) || record[key] < 0 || record[key] > 100_000_000 || (key === "units" && !Number.isInteger(record[key]))) throw new Error(`${key} must be a valid nonnegative number.`);
      clean[key] = record[key];
    }
    if (clean.minRent !== undefined && clean.maxRent !== undefined && clean.minRent > clean.maxRent) throw new Error("minRent cannot exceed maxRent.");
    return clean;
  });
}

function emulatorEnvironment(command) {
  const variable = command === "set-admin" ? "FIREBASE_AUTH_EMULATOR_HOST" : "FIRESTORE_EMULATOR_HOST";
  if (!/^(localhost|127\.0\.0\.1):\d+$/.test(process.env[variable] || "")) throw new Error(`Demo commands require ${variable}=127.0.0.1:PORT. No cloud changes were made.`);
}

async function main() {
  const { command, options, demo } = parseArguments(process.argv.slice(2));
  if (["help", "--help"].includes(command)) {
    console.log("Usage:\n  node scripts/admin.mjs properties --file PATH [--project demo-rental-lens]\n  node scripts/admin.mjs set-admin --uid UID [--remove] [--project demo-rental-lens]\n\nDemo commands require their local emulator environment variable. Live changes require --project PROJECT_ID --production and operator-provided Application Default Credentials. No credentials are stored in this repository.");
    return;
  }
  if (demo) emulatorEnvironment(command);
  else if (process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error("Unset emulator variables before a --production command to avoid targeting the wrong environment.");
  // Validate every property before initializing an Admin SDK client.
  const properties = command === "properties" ? validateProperties(JSON.parse(await readFile(options.file || "", "utf8"))) : null;
  if (command === "set-admin" && (typeof options.uid !== "string" || !options.uid || options.uid.length > 128)) throw new Error("set-admin requires --uid UID.");
  const { initializeApp, applicationDefault, deleteApp } = requireFunctions("firebase-admin/app");
  const app = initializeApp({ projectId: options.project, ...(demo ? {} : { credential: applicationDefault() }) }, "rentremark-admin-cli");
  try {
    if (command === "properties") {
      const { getFirestore } = requireFunctions("firebase-admin/firestore"), db = getFirestore(app);
      await db.runTransaction(async (transaction) => {
        const documents = properties.map(({ id }) => db.collection("properties").doc(id));
        const existing = await transaction.getAll(...documents);
        properties.forEach(({ id, ...metadata }, index) => transaction.set(documents[index], {
          ...metadata, updatedAt: new Date(),
          ...(!existing[index].exists ? { createdAt: new Date(), overallRating: null, reviewCount: 0, ratings: { landlord: null, leasing: null, maintenance: null } } : {}),
        }, { merge: true }));
        transaction.set(db.collection("auditLog").doc(), { actorUid: "admin-cli", action: "properties.imported", subjectId: options.project, count: properties.length, createdAt: new Date() });
      });
      console.log(`Updated ${properties.length} public property record(s) in ${options.project}. Existing review aggregates were preserved.`);
      await db.terminate();
    } else {
      const { getAuth } = requireFunctions("firebase-admin/auth"), auth = getAuth(app), user = await auth.getUser(options.uid);
      const claims = { ...(user.customClaims || {}) };
      if (options.remove) delete claims.admin; else claims.admin = true;
      await auth.setCustomUserClaims(options.uid, claims);
      if (options.remove) await auth.revokeRefreshTokens(options.uid);
      console.log(`Administrator claim ${options.remove ? "removed" : "granted"} for ${options.uid} in ${options.project}. The user must refresh their ID token. Revoked access tokens can remain usable until expiry; follow emergency account suspension procedures if immediate removal is required.`);
    }
  } finally { await deleteApp(app); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch((error) => { console.error(`Admin command failed: ${error.message}`); process.exitCode = 1; });
