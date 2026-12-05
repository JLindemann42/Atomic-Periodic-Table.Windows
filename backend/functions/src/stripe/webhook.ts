/**
 * Website purchases through Stripe: the webhook that grants them and the daily sweep that keeps them.
 *
 * The website (Atomic-Periodic-Table.Web) sells each plan with a Stripe Payment Link and sends the signed-in account's
 * Firebase uid as client_reference_id. Stripe then calls stripeWebhook:
 *
 *   checkout.session.completed / .async_payment_succeeded  ->  a paid checkout: write the lease (grant.ts decides)
 *   charge.refunded (fully)                                ->  end the lease that payment granted
 *
 * Every payment is bound in receipts/{sha256("stripe:" + paymentIntent)} to the account it was granted to, so a
 * replayed or forwarded event cannot grant it to a second account. Payments that cannot be granted (no account, an
 * upgrade without the plan below, an unknown product) are recorded there with status "review" and logged as errors,
 * so they can be refunded from the Stripe dashboard.
 *
 * Secrets (firebase functions:secrets:set ...): STRIPE_SECRET_KEY (a restricted key with read access to Checkout
 * Sessions, Payment Intents and Charges is enough) and STRIPE_WEBHOOK_SECRET (the endpoint's whsec_...).
 */

import { createHash } from "node:crypto";
import Stripe from "stripe";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { defineSecret } from "firebase-functions/params";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { AccountState, Lease, PRODUCTS, PaymentState, decide, needsRenewal, renew } from "./grant";

const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");

if (!getApps().length) initializeApp();
const db = () => getFirestore();
const stripeClient = () => new Stripe(STRIPE_SECRET_KEY.value());

export const receiptId = (paymentId: string) => createHash("sha256").update(`stripe:${paymentId}`).digest("hex");

/** Firestore lease <-> plain lease (epoch ms). */
const toMs = (t: unknown): number | null | undefined =>
  t == null ? (t as null | undefined) : t instanceof Timestamp ? t.toMillis() : typeof t === "number" ? t : undefined;
const readLease = (raw: Record<string, unknown> | undefined): Lease | null =>
  raw ? ({ ...raw, verifiedAt: toMs(raw.verifiedAt) ?? undefined, expiresAt: toMs(raw.expiresAt) } as Lease) : null;
const writeLease = (lease: Lease) => ({
  ...lease,
  verifiedAt: lease.verifiedAt != null ? Timestamp.fromMillis(lease.verifiedAt) : FieldValue.serverTimestamp(),
  expiresAt: lease.expiresAt != null ? Timestamp.fromMillis(lease.expiresAt) : null,
});

/** A Firebase uid as the website sends it: 1-128 characters, no slashes (it becomes a document id). */
const plausibleUid = (uid: unknown): uid is string => typeof uid === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(uid);

/** The product a checkout sold: its first line item's product id. */
async function productOf(stripe: Stripe, sessionId: string): Promise<string | null> {
  const items = await stripe.checkout.sessions.listLineItems(sessionId, { limit: 5 });
  for (const item of items.data) {
    const product = item.price?.product;
    const id = typeof product === "string" ? product : product?.id;
    if (id && PRODUCTS[id]) return id;
  }
  const first = items.data[0]?.price?.product;
  return typeof first === "string" ? first : first?.id ?? null;
}

/** A paid checkout: grant it, or record why not. */
async function handlePaidCheckout(stripe: Stripe, session: Stripe.Checkout.Session): Promise<void> {
  const paymentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? session.id;
  const uid = session.client_reference_id;
  const productId = await productOf(stripe, session.id);
  const receiptRef = db().collection("receipts").doc(receiptId(paymentId));
  const base = {
    platform: "stripe",
    productId,
    paymentId,
    sessionId: session.id,
    livemode: session.livemode,
    email: session.customer_details?.email ?? null,
  };

  if (!plausibleUid(uid) || !(await getAuth().getUser(uid).then(() => true, () => false))) {
    await receiptRef.set({ ...base, uid: uid ?? null, status: "review", reason: "no matching account", boundAt: FieldValue.serverTimestamp() }, { merge: true });
    logger.error("Stripe payment without a matching account: refund or grant it by hand", { sessionId: session.id, uid });
    return;
  }

  await db().runTransaction(async (tx) => {
    const entRef = db().collection("entitlements").doc(uid);
    const userRef = db().collection("users").doc(uid);
    const [receipt, ent, user] = await Promise.all([tx.get(receiptRef), tx.get(entRef), tx.get(userRef)]);

    const boundTo = receipt.exists ? receipt.get("uid") : null;
    if (boundTo && boundTo !== uid) {
      logger.error("Stripe payment already bound to another account; not granted again", { sessionId: session.id, uid, boundTo });
      return;
    }

    const userEnt = (user.get("entitlements") ?? {}) as Record<string, unknown>;
    const state: AccountState = {
      web: readLease(ent.get("web")),
      ultimate: readLease(ent.get("ultimate")),
      appTiers: { android: (userEnt.android as string) ?? null, windows: (userEnt.windows as string) ?? null },
    };
    const decision = decide(productId ?? "", paymentId, state, Date.now());

    if (decision.action === "grant") {
      tx.set(entRef, { [decision.field]: writeLease(decision.lease), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      tx.set(receiptRef, { ...base, uid, status: "granted", grant: decision.field, boundAt: FieldValue.serverTimestamp() }, { merge: true });
      logger.info("Stripe purchase granted", { uid, productId, field: decision.field });
    } else if (decision.action === "already") {
      tx.set(receiptRef, { ...base, uid, status: "granted", note: decision.reason, boundAt: FieldValue.serverTimestamp() }, { merge: true });
      logger.warn("Stripe purchase of a plan the account already exceeds", { uid, productId, reason: decision.reason });
    } else {
      const reason = decision.action === "unknownProduct" ? `unknown product ${decision.productId}` : decision.reason;
      tx.set(receiptRef, { ...base, uid, status: "review", reason, boundAt: FieldValue.serverTimestamp() }, { merge: true });
      logger.error("Stripe purchase not granted: refund it or grant it by hand", { uid, productId, reason });
    }
  });
}

/** A full refund ends the lease that payment granted (a partial refund leaves it). */
async function handleRefund(charge: Stripe.Charge): Promise<void> {
  if (!charge.refunded) return;
  const paymentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
  if (!paymentId) return;
  const receiptRef = db().collection("receipts").doc(receiptId(paymentId));
  await db().runTransaction(async (tx) => {
    const receipt = await tx.get(receiptRef);
    const uid = receipt.get("uid");
    if (!receipt.exists || !uid) return;
    const entRef = db().collection("entitlements").doc(uid);
    const ent = await tx.get(entRef);
    const update: Record<string, unknown> = {};
    for (const field of ["web", "ultimate"]) {
      if (ent.get(`${field}.paymentId`) === paymentId) update[`${field}.active`] = false;
    }
    if (Object.keys(update).length) tx.update(entRef, { ...update, updatedAt: FieldValue.serverTimestamp() });
    tx.set(receiptRef, { status: "refunded", refundedAt: FieldValue.serverTimestamp() }, { merge: true });
    logger.info("Stripe refund: lease ended", { uid, paymentId });
  });
}

/** Stripe's webhook endpoint. Point a Stripe webhook at its URL with the events listed above. */
export const stripeWebhook = onRequest(
  { secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET], cors: false },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("POST only");
      return;
    }
    const stripe = stripeClient();
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.rawBody, req.get("stripe-signature") ?? "", STRIPE_WEBHOOK_SECRET.value());
    } catch (err) {
      logger.warn("Stripe webhook with a bad signature", { error: String(err) });
      res.status(400).send("Bad signature");
      return;
    }
    try {
      switch (event.type) {
        case "checkout.session.completed":
        case "checkout.session.async_payment_succeeded": {
          const session = event.data.object as Stripe.Checkout.Session;
          if (session.payment_status === "paid" || session.payment_status === "no_payment_required") {
            await handlePaidCheckout(stripe, session);
          }
          break;
        }
        case "charge.refunded":
          await handleRefund(event.data.object as Stripe.Charge);
          break;
        default:
          break;
      }
      res.status(200).send({ received: true });
    } catch (err) {
      // A 5xx makes Stripe retry, which is what a passing Firestore or Stripe hiccup needs.
      logger.error("Stripe webhook failed", { type: event.type, id: event.id, error: String(err) });
      res.status(500).send("Failed");
    }
  },
);

/** What Stripe says about a payment now. Anything Stripe could not answer is "unknown", never a refund. */
async function paymentState(stripe: Stripe, paymentId: string): Promise<PaymentState> {
  try {
    const intent = await stripe.paymentIntents.retrieve(paymentId, { expand: ["latest_charge"] });
    const charge = intent.latest_charge as Stripe.Charge | null;
    if (intent.status !== "succeeded") return intent.status === "canceled" ? "refunded" : "unknown";
    if (charge?.refunded) return "refunded";
    // A chargeback the buyer won takes the money back like a refund.
    if (charge?.disputed) {
      const disputes = await stripe.disputes.list({ charge: charge.id, limit: 10 });
      if (disputes.data.some((d) => d.status === "lost")) return "refunded";
    }
    return "paid";
  } catch (err) {
    logger.warn("Stripe did not answer for a payment", { paymentId, error: String(err) });
    return "unknown";
  }
}

/**
 * Daily: re-verify Stripe leases that run out within RENEW_WITHIN_DAYS and extend them (docs/ultimate-sync-plan.md).
 * A refunded payment's lease is ended; one Stripe could not answer for is left to run and tried again tomorrow.
 */
export const sweepStripeLeases = onSchedule({ schedule: "every day 04:00", timeZone: "Europe/Stockholm", secrets: [STRIPE_SECRET_KEY] }, async () => {
  const stripe = stripeClient();
  const now = Date.now();
  const cutoff = Timestamp.fromMillis(now + 11 * 24 * 60 * 60 * 1000);
  let renewed = 0;
  let ended = 0;
  for (const field of ["web", "ultimate"] as const) {
    const snap = await db().collection("entitlements").where(`${field}.expiresAt`, "<", cutoff).get();
    for (const doc of snap.docs) {
      const lease = readLease(doc.get(field));
      if (!lease || !needsRenewal(lease, now)) continue;
      const next = renew(lease, await paymentState(stripe, lease.paymentId!), now);
      if (!next) continue;
      await doc.ref.update({ [field]: writeLease(next), updatedAt: FieldValue.serverTimestamp() });
      if (next.active) renewed++;
      else ended++;
    }
  }
  logger.info("Stripe lease sweep", { renewed, ended });
});
