/**
 * What a Stripe purchase on the website grants, as pure functions so every rule is unit-tested.
 *
 * The website sells five Stripe products (see PRODUCTS). Three are plans, two are upgrades sold only to someone who
 * already owns the plan below. A paid checkout becomes a lease in entitlements/{uid}, the same shape the website and
 * the apps already read (docs/ultimate-sync-plan.md):
 *
 *   web:      { active, tier: "pro" | "pro+", source: "stripe", productId, paymentId, verifiedAt, expiresAt }
 *   ultimate: { active,                       source: "stripe", productId, paymentId, verifiedAt, expiresAt }
 *
 * A lease runs LEASE_DAYS and the daily sweep re-verifies the payment with Stripe and extends it. A refund ends it.
 */

export type WebTier = "pro" | "pro+";

export interface ProductGrant {
  /** Which lease the product writes. */
  lease: "web" | "ultimate";
  /** The web tier, for web leases. */
  tier?: WebTier;
  /**
   * An upgrade is sold only to the owner of the plan below:
   *  - "web-pro": a valid web lease of tier "pro" (Web PRO -> Web PRO+)
   *  - "pro-plus-anywhere": PRO+ on the web (lease) or in either app (users/{uid}.entitlements) (PRO+ -> Ultimate)
   */
  requires?: "web-pro" | "pro-plus-anywhere";
  name: string;
}

/** The website's Stripe products (Stripe dashboard, test and live use the same ids only if created in both). */
export const PRODUCTS: Record<string, ProductGrant> = {
  prod_VklrwvhSEIsrDc: { lease: "web", tier: "pro", name: "Atomic PRO" },
  prod_VklrCLxU465gSx: { lease: "web", tier: "pro+", name: "Atomic PRO+" },
  prod_VklrtVDjtaEw2R: { lease: "web", tier: "pro+", requires: "web-pro", name: "Atomic PRO+ Upgrade (from Web PRO)" },
  prod_VklrVVygvFikar: { lease: "ultimate", name: "Atomic PRO+ Ultimate" },
  prod_Vkls4LTl6r4p4T: { lease: "ultimate", requires: "pro-plus-anywhere", name: "Atomic PRO+ Ultimate Upgrade (from PRO+)" },
};

export const LEASE_DAYS = 30;
/** The sweep renews leases that expire within this many days. */
export const RENEW_WITHIN_DAYS = 10;

const DAY = 24 * 60 * 60 * 1000;
const RANK: Record<string, number> = { free: 0, pro: 1, "pro+": 2 };

export interface Lease {
  active: boolean;
  tier?: WebTier;
  source?: string;
  productId?: string;
  paymentId?: string;
  /** epoch ms, as read back (Firestore Timestamps are converted by the caller) */
  verifiedAt?: number;
  expiresAt?: number | null;
}

/** The parts of the account a grant depends on. */
export interface AccountState {
  web?: Lease | null;
  ultimate?: Lease | null;
  /** users/{uid}.entitlements: the apps' own store tiers ("free" | "pro" | "pro+"), client-written. */
  appTiers?: { android?: string | null; windows?: string | null };
}

/** A lease counts while it is active and not past expiresAt; no expiresAt means no expiry. */
export function leaseValid(lease: Lease | null | undefined, now: number): boolean {
  if (!lease || lease.active !== true) return false;
  return lease.expiresAt == null || now < lease.expiresAt;
}

export type Decision =
  | { action: "grant"; field: "web" | "ultimate"; lease: Lease }
  | { action: "already"; reason: string }
  | { action: "ineligible"; reason: string }
  | { action: "unknownProduct"; productId: string };

/**
 * What a paid checkout of `productId` does to the account.
 *
 * - An upgrade bought by someone who does not own the plan below is not granted ("ineligible"): the cheaper upgrade
 *   price would otherwise buy the full plan. The payment is recorded for review so it can be refunded.
 * - A purchase never lowers what the account has: Web PRO bought by a Web PRO+ owner changes nothing ("already").
 */
export function decide(productId: string, paymentId: string, state: AccountState, now: number): Decision {
  const product = PRODUCTS[productId];
  if (!product) return { action: "unknownProduct", productId };

  const webTier = leaseValid(state.web, now) ? state.web!.tier ?? "pro" : "free";
  const appPlus = state.appTiers?.android === "pro+" || state.appTiers?.windows === "pro+";

  if (product.requires === "web-pro" && webTier !== "pro") {
    return { action: "ineligible", reason: webTier === "pro+" ? "already owns Web PRO+" : "does not own Web PRO" };
  }
  if (product.requires === "pro-plus-anywhere" && webTier !== "pro+" && !appPlus) {
    return { action: "ineligible", reason: "does not own PRO+ on the web, Android or Windows" };
  }

  const lease: Lease = {
    active: true,
    source: "stripe",
    productId,
    paymentId,
    verifiedAt: now,
    expiresAt: now + LEASE_DAYS * DAY,
  };

  // Ultimate is the top plan; buying it again (or a retried webhook) just writes a fresh lease.
  if (product.lease === "ultimate") return { action: "grant", field: "ultimate", lease };

  const tier = product.tier!;
  if (RANK[webTier] > RANK[tier]) return { action: "already", reason: `already owns Web ${webTier.toUpperCase()}` };
  return { action: "grant", field: "web", lease: { ...lease, tier } };
}

/** Should the sweep re-verify this lease now? Only Stripe leases that are still active and expire soon. */
export function needsRenewal(lease: Lease | null | undefined, now: number): boolean {
  if (!lease || lease.active !== true || lease.source !== "stripe" || !lease.paymentId) return false;
  return lease.expiresAt != null && lease.expiresAt - now < RENEW_WITHIN_DAYS * DAY;
}

/** What Stripe says about a payment, reduced to the three states the plan doc requires (never a boolean). */
export type PaymentState = "paid" | "refunded" | "unknown";

/** The lease after the sweep asked Stripe: extended when paid, ended when refunded, untouched when unknown. */
export function renew(lease: Lease, payment: PaymentState, now: number): Lease | null {
  if (payment === "paid") return { ...lease, verifiedAt: now, expiresAt: now + LEASE_DAYS * DAY };
  if (payment === "refunded") return { ...lease, active: false };
  return null; // Stripe could not answer: leave the lease to run, try again tomorrow
}
