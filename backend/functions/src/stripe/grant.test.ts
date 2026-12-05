import { test } from "node:test";
import assert from "node:assert/strict";
import Stripe from "stripe";
import { LEASE_DAYS, decide, leaseValid, needsRenewal, renew } from "./grant";

const NOW = Date.UTC(2026, 11, 5);
const DAY = 86_400_000;
const PRO = "prod_VklrwvhSEIsrDc";
const PLUS = "prod_VklrCLxU465gSx";
const PLUS_UPGRADE = "prod_VklrtVDjtaEw2R";
const ULTIMATE = "prod_VklrVVygvFikar";
const ULTIMATE_UPGRADE = "prod_Vkls4LTl6r4p4T";
const webLease = (tier: "pro" | "pro+", expiresAt = NOW + 20 * DAY) => ({ active: true, tier, source: "stripe", paymentId: "pi_old", expiresAt });

test("plans grant a 30-day lease of the right kind and tier", () => {
  const pro = decide(PRO, "pi_1", {}, NOW);
  assert.equal(pro.action, "grant");
  assert.ok(pro.action === "grant" && pro.field === "web" && pro.lease.tier === "pro");
  assert.ok(pro.action === "grant" && pro.lease.expiresAt === NOW + LEASE_DAYS * DAY && pro.lease.paymentId === "pi_1" && pro.lease.source === "stripe");
  const plus = decide(PLUS, "pi_2", {}, NOW);
  assert.ok(plus.action === "grant" && plus.field === "web" && plus.lease.tier === "pro+");
  const ult = decide(ULTIMATE, "pi_3", {}, NOW);
  assert.ok(ult.action === "grant" && ult.field === "ultimate" && ult.lease.tier === undefined);
});

test("the PRO+ upgrade needs Web PRO", () => {
  assert.equal(decide(PLUS_UPGRADE, "pi", {}, NOW).action, "ineligible");
  assert.equal(decide(PLUS_UPGRADE, "pi", { web: webLease("pro", NOW - DAY) }, NOW).action, "ineligible", "an expired lease does not count");
  assert.equal(decide(PLUS_UPGRADE, "pi", { web: webLease("pro+") }, NOW).action, "ineligible");
  const ok = decide(PLUS_UPGRADE, "pi", { web: webLease("pro") }, NOW);
  assert.ok(ok.action === "grant" && ok.lease.tier === "pro+");
});

test("the Ultimate upgrade needs PRO+ on the web or in either app", () => {
  assert.equal(decide(ULTIMATE_UPGRADE, "pi", { web: webLease("pro") }, NOW).action, "ineligible");
  assert.equal(decide(ULTIMATE_UPGRADE, "pi", { appTiers: { android: "pro" } }, NOW).action, "ineligible");
  assert.equal(decide(ULTIMATE_UPGRADE, "pi", { web: webLease("pro+") }, NOW).action, "grant");
  assert.equal(decide(ULTIMATE_UPGRADE, "pi", { appTiers: { android: "pro+" } }, NOW).action, "grant");
  assert.equal(decide(ULTIMATE_UPGRADE, "pi", { appTiers: { windows: "pro+" } }, NOW).action, "grant");
});

test("a purchase never lowers the plan, and unknown products are reported", () => {
  assert.equal(decide(PRO, "pi", { web: webLease("pro+") }, NOW).action, "already");
  assert.equal(decide(PLUS, "pi", { web: webLease("pro+") }, NOW).action, "grant", "a retried webhook writes the same lease again");
  assert.deepEqual(decide("prod_nope", "pi", {}, NOW), { action: "unknownProduct", productId: "prod_nope" });
});

test("the sweep renews soon-expiring Stripe leases, ends refunded ones, leaves unknown ones alone", () => {
  assert.equal(needsRenewal(webLease("pro", NOW + 5 * DAY), NOW), true);
  assert.equal(needsRenewal(webLease("pro", NOW + 25 * DAY), NOW), false, "not yet");
  assert.equal(needsRenewal({ ...webLease("pro", NOW + 5 * DAY), source: "microsoft" }, NOW), false, "other stores' leases are not Stripe's to renew");
  assert.equal(needsRenewal({ ...webLease("pro", NOW + 5 * DAY), active: false }, NOW), false);
  const lease = webLease("pro", NOW + 5 * DAY);
  assert.equal(renew(lease, "paid", NOW)!.expiresAt, NOW + LEASE_DAYS * DAY);
  assert.equal(renew(lease, "refunded", NOW)!.active, false);
  assert.equal(renew(lease, "unknown", NOW), null);
  assert.equal(leaseValid({ active: true, expiresAt: null }, NOW), true);
  assert.equal(leaseValid({ active: true, expiresAt: NOW - 1 }, NOW), false);
});

test("webhook signatures: a signed payload verifies, a tampered one does not (as stripeWebhook checks them)", () => {
  const stripe = new Stripe("sk_test_dummy");
  const secret = "whsec_test_secret";
  const payload = JSON.stringify({ id: "evt_1", object: "event", type: "checkout.session.completed", data: { object: { id: "cs_1" } } });
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
  const event = stripe.webhooks.constructEvent(Buffer.from(payload), header, secret);
  assert.equal(event.type, "checkout.session.completed");
  assert.throws(() => stripe.webhooks.constructEvent(Buffer.from(payload.replace("cs_1", "cs_2")), header, secret));
  assert.throws(() => stripe.webhooks.constructEvent(Buffer.from(payload), header, "whsec_other"));
});
