# Website purchases through Stripe

The website (Atomic-Periodic-Table.Web) sells Web PRO, Web PRO+ and PRO+ Ultimate, plus two upgrades, with Stripe
Payment Links. This backend turns a paid checkout into the same lease the website and the apps already read
(`entitlements/{uid}`, see [ultimate-sync-plan.md](ultimate-sync-plan.md)). Code: `backend/functions/src/stripe/`.

| Stripe product | Grants | Sold to |
| --- | --- | --- |
| `prod_VklrwvhSEIsrDc` Atomic PRO | `web` lease, tier `pro` | everyone |
| `prod_VklrCLxU465gSx` Atomic PRO+ | `web` lease, tier `pro+` | everyone |
| `prod_VklrtVDjtaEw2R` Atomic PRO+ Upgrade | `web` lease, tier `pro+` | owners of Web PRO |
| `prod_VklrVVygvFikar` Atomic PRO+ Ultimate | `ultimate` lease | everyone |
| `prod_Vkls4LTl6r4p4T` Atomic PRO+ Upgrade (to Ultimate) | `ultimate` lease | owners of PRO+ on the web, Android or Windows |

The two upgrades share a name in Stripe; renaming the second to "Atomic PRO+ Ultimate Upgrade" avoids mix-ups. The
ids are what count (`PRODUCTS` in `grant.ts`).

## How it works

1. The website sends the signed-in account's Firebase uid to the Payment Link as `client_reference_id`.
2. Stripe calls **`stripeWebhook`** with `checkout.session.completed` (or `checkout.session.async_payment_succeeded`).
   The function checks the signature, reads the product from the session's line items, and in one transaction:
   - binds the payment in `receipts/{sha256("stripe:" + payment_intent)}` to that uid (a payment is never granted
     to a second account);
   - writes the lease: `entitlements/{uid}.web = { active, tier, source: "stripe", productId, paymentId, verifiedAt,
     expiresAt }`, or `.ultimate` without `tier`. Leases run 30 days.
3. **`sweepStripeLeases`** runs daily at 04:00 (Stockholm). For Stripe leases that run out within 10 days it asks
   Stripe about the payment: still paid → extended 30 days; refunded or a lost chargeback → `active: false`;
   Stripe unreachable → left alone and tried again tomorrow (never revoked on silence).
4. `charge.refunded` (a full refund) ends the lease that payment granted at once.

Rules in `grant.ts`, all unit-tested (`npm test`):
- A purchase never lowers the plan (Web PRO bought by a Web PRO+ owner changes nothing).
- An upgrade bought by someone without the plan below is **not granted**: its lower price would otherwise buy the full
  plan. The website only shows upgrades to eligible accounts, so this needs someone to use the link directly.

**Payments that need a person**: a checkout without an account (the link opened outside the website), an ineligible
upgrade, or an unknown product is recorded in `receipts/` with `status: "review"` and a `reason`, and logged as an
error ("refund it or grant it by hand"). Check the Functions logs or query `receipts` where `status == "review"`, and
refund from the Stripe dashboard (or write the lease by hand in the console).

## Setup

Do it in **test mode** first (Stripe's test keys, test Payment Links, card 4242 4242 4242 4242), then repeat with
live keys.

1. **Blaze plan.** Functions need the project (`atomic---periodic-table-41532`) on Blaze; see
   [ultimate-sync-setup.md](ultimate-sync-setup.md), step 1.
2. **Stripe key.** Stripe dashboard → Developers → API keys → create a *restricted* key with **Read** on Checkout
   Sessions, Payment Intents, Charges and Disputes (nothing else is needed). Then:
   ```
   cd backend
   firebase functions:secrets:set STRIPE_SECRET_KEY
   ```
3. **Webhook secret placeholder.** The deploy needs the second secret to exist; set a placeholder now and the real one
   in step 5:
   ```
   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
   ```
4. **Deploy the functions only.**
   ```
   firebase deploy --only functions
   ```
   Not `npm run deploy`: that also deploys `firestore.rules`, which must wait until the Windows client no longer
   writes `entitlements.ultimate` (see the header of `firestore.rules`). The deploy prints the URL of
   `stripeWebhook`.
5. **Webhook endpoint.** Stripe dashboard → Developers → Webhooks → *Add endpoint*: the `stripeWebhook` URL, events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `charge.refunded`. Copy its signing
   secret (`whsec_...`), set it, and deploy again so the function picks it up:
   ```
   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
   firebase deploy --only functions
   ```
6. **Payment Links.** One per product; under *After payment*, redirect to `https://atomic.jlindemann.se/account/`.
   Put each link and price in the website's `src/tiers.mjs` (see its GUIDE.md, "Opening purchases on the website").
7. **Try it.** Sign in on the website, buy Web PRO with the test card, and check `entitlements/{uid}.web` in the
   Firestore console; the website's user page should show Web PRO. Refund it in Stripe and the lease turns inactive.

**Reading the lease.** The website reads `entitlements/{uid}` as its owner. The live project's Firestore rules must
allow that (`allow read: if request.auth.uid == uid`, as in `firestore.rules`); writes stay server-only.
