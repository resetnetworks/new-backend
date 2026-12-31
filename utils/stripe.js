import Stripe from "stripe";
export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "sk_test_placeholder");

/**
 * 🔁 Create a recurring Stripe price for an artist subscription
 * @param {string} artistName - The name of the artist
 * @param {number} priceInRupees - e.g., 149
 * @returns {string} stripePriceId
 */
export const createArtistStripeSubscriptionPrice = async (artistName, priceInRupees) => {
  // 1. Create Stripe Product
  const product = await stripe.products.create({
    name: `Subscription for ${artistName}`,
  });

  // 2. Create recurring monthly Price
  const price = await stripe.prices.create({
    unit_amount: priceInRupees * 100, // Amount in paisa
    currency: "inr",
    recurring: { interval: "month" },
    product: product.id,
  });

  return price.id; // ✅ Save this to artist.stripePriceId
};

/**
 * 💰 Creates a Stripe PaymentIntent with optional metadata.
 * @param {number} amount - in INR (e.g., 199)
 * @param {string} userId - MongoDB ObjectId
 * @param {object} metadata - Optional: { itemType, itemId, transactionId }
 * @returns Stripe PaymentIntent
 */
export const createStripePaymentIntent = async (
  amount,
  userId,
  metadata = {},
  currency = "inr"
) => {
  const normalizedCurrency = (currency || "inr").toLowerCase();
  const zeroDecimalCurrencies = ["jpy", "krw", "vnd", "huf"];
  const unitAmount = zeroDecimalCurrencies.includes(normalizedCurrency)
    ? Math.round(Number(amount))
    : Math.round(Number(amount) * 100);

  const paymentIntent = await stripe.paymentIntents.create({
    amount: unitAmount,
    currency: normalizedCurrency,
    payment_method_types: ["card"],
    description: metadata?.itemType === "wallet-recharge" ? "Reset Wallet Recharge" : "Artist Subscription Payment",
    statement_descriptor_suffix: metadata?.itemType === "wallet-recharge" ? "WALLET" : "SUB",
    shipping: {
      name: "Test User",
      address: {
        line1: "123 Test Street",
        postal_code: "123456",
        city: "Mumbai",
        state: "MH",
        country: "IN",
      },
    },
    metadata: {
      userId: String(userId),
      ...Object.fromEntries(
        Object.entries(metadata).map(([k, v]) => [k, String(v)])
      ),
    },
  });

  return paymentIntent;
};

export const getOrCreateStripeCustomer = async (user) => {
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  if (user.stripeCustomerId) return user.stripeCustomerId;

  const customer = await stripe.customers.create({
    email: user.email,
    name: user.name,
    metadata: { userId: user._id.toString() },
  });

  user.stripeCustomerId = customer.id;
  
  // await user.save();

  return customer.id;
};
