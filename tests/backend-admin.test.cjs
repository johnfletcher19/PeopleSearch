"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
let helper;
test.before(async () => { helper = await import("../scripts/admin.mjs"); });
test("admin CLI defaults to demo and requires explicit live confirmation", () => {
  assert.equal(helper.parseArguments(["properties", "--file", "public.json"]).options.project, "demo-rental-lens");
  assert.throws(() => helper.parseArguments(["set-admin", "--uid", "person", "--project", "peoplesearch-7275b"]), /--production/);
  assert.equal(helper.parseArguments(["set-admin", "--uid", "person", "--project", "peoplesearch-7275b", "--production"]).demo, false);
  assert.throws(() => helper.parseArguments(["properties", "--production"]), /demo project/);
});
test("public property import rejects private data and forged review aggregates", () => {
  const property = { id: "building", name: "Building", address: "100 Public Avenue", city: "Boston", state: "MA" };
  for (const patch of [{ reviews: ["text"] }, { applicantEmail: "private@example.com" }, { reviewCount: 999 }, { ratings: { landlord: 5 } }, { image: "http://insecure.example.com/image.jpg" }]) assert.throws(() => helper.validateProperties({ ...property, ...patch }));
  assert.equal(helper.validateProperties({ ...property, amenities: ["Laundry"], minRent: 1000, maxRent: 2000 })[0].name, "Building");
  assert.throws(() => helper.validateProperties([property, property]), /unique ID/);
});
