import { StatusCodes } from "http-status-codes";
import { walletSubscriptionService } from "../services/walletSubscription.service.js";
import { DEFAULT_WALLET_CURRENCY } from "../domain/money.js";
import { UnauthenticatedError } from "../../../errors/index.js";

const requireAuthenticatedUserId = (req) => {
  const userId = req.user?._id;
  if (!userId) {
    throw new UnauthenticatedError("Authentication required");
  }
  return userId;
};

/**
 * Subscribe to an artist using available wallet balance
 * @route POST /api/subscriptions/wallet/artist/:artistId
 * @route POST /api/v2/wallet/subscribe/artist/:artistId
 */
export const createWalletSubscription = async (req, res) => {
  const userId = requireAuthenticatedUserId(req);
  const { artistId } = req.params;
  const { cycle = "1m", currency = DEFAULT_WALLET_CURRENCY, isTrial = false, funnelId } = req.body;

  const result = await walletSubscriptionService.subscribeWithWallet({
    userId,
    artistId,
    cycle,
    currency,
    isTrialRequested: Boolean(isTrial),
    funnelId,
  });

  if (!result.success) {
    return res.status(StatusCodes.BAD_REQUEST).json({
      success: false,
      reason: result.reason,
      message: result.message,
      data: {
        availableBalance: result.availableBalance,
        requiredAmount: result.requiredAmount,
        currency: result.currency,
      },
    });
  }

  return res.status(StatusCodes.CREATED).json({
    success: true,
    message: result.message,
    data: {
      subscriptionId: result.subscriptionId,
      validUntil: result.validUntil,
      isTrial: result.isTrial,
      trialEndsAt: result.trialEndsAt,
      remainingBalance: result.remainingBalance,
      invoiceNumber: result.invoiceNumber,
    },
  });
};

/**
 * Retrieve user's subscription renewal payment preferences for an artist
 * @route GET /api/subscriptions/artist/:artistId/preference
 */
export const getSubscriptionPreference = async (req, res) => {
  const userId = requireAuthenticatedUserId(req);
  const { artistId } = req.params;

  const { Subscription } = await import("../../../models/Subscription.js");
  const subscription = await Subscription.findOne({
    userId,
    artistId,
    status: { $in: ["active", "trialing"] },
  });

  if (!subscription) {
    return res.status(StatusCodes.NOT_FOUND).json({
      success: false,
      message: "Active subscription not found for this artist",
    });
  }

  return res.status(StatusCodes.OK).json({
    success: true,
    data: {
      artistId,
      paymentSource: subscription.paymentSource || "gateway",
      fallbackGateway: subscription.fallbackGateway || null,
      hasFallbackAuthorization: Boolean(subscription.fallbackPaymentMethodId),
      fallbackPaymentMethodId: subscription.fallbackPaymentMethodId || null,
      cycle: subscription.cycle,
      validUntil: subscription.validUntil,
      status: subscription.status,
    },
  });
};

/**
 * Update user's subscription renewal payment preferences (e.g. set fallback gateway and payment method)
 * @route PUT /api/subscriptions/artist/:artistId/preference
 */
export const updateSubscriptionPreference = async (req, res) => {
  const userId = requireAuthenticatedUserId(req);
  const { artistId } = req.params;
  const { paymentSource, fallbackGateway, fallbackPaymentMethodId } = req.body;

  const { Subscription } = await import("../../../models/Subscription.js");
  const subscription = await Subscription.findOne({
    userId,
    artistId,
    status: { $in: ["active", "trialing"] },
  });

  if (!subscription) {
    return res.status(StatusCodes.NOT_FOUND).json({
      success: false,
      message: "Active subscription not found for this artist",
    });
  }

  if (paymentSource && ["wallet", "gateway"].includes(paymentSource)) {
    subscription.paymentSource = paymentSource;
  }

  if (fallbackGateway !== undefined) {
    if (fallbackGateway !== null && !["stripe", "razorpay", "paypal"].includes(fallbackGateway)) {
      return res.status(StatusCodes.BAD_REQUEST).json({
        success: false,
        message: "Invalid fallback gateway. Allowed: stripe, razorpay, paypal, or null",
      });
    }
    subscription.fallbackGateway = fallbackGateway;
  }

  if (fallbackPaymentMethodId !== undefined) {
    subscription.fallbackPaymentMethodId = fallbackPaymentMethodId;
  }

  await subscription.save();

  return res.status(StatusCodes.OK).json({
    success: true,
    message: "Subscription renewal preference updated successfully",
    data: {
      artistId,
      paymentSource: subscription.paymentSource,
      fallbackGateway: subscription.fallbackGateway,
      fallbackPaymentMethodId: subscription.fallbackPaymentMethodId,
    },
  });
};
