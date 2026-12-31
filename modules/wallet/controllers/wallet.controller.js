import { StatusCodes } from "http-status-codes";
import { walletService } from "../services/wallet.service.js";
import { walletFundingService } from "../services/walletFunding.service.js";
import { UnauthenticatedError } from "../../../errors/index.js";

const requireAuthenticatedUserId = (req) => {
  const userId = req.user?._id;
  if (!userId) {
    throw new UnauthenticatedError("Authentication required");
  }
  return userId;
};

/**
 * Get current authenticated user's wallet balance
 * @route GET /api/v2/wallet/balance
 */
export const getWalletBalance = async (req, res) => {
  const userId = requireAuthenticatedUserId(req);
  const wallet = await walletService.getWallet(userId);

  return res.status(StatusCodes.OK).json({
    success: true,
    wallet: {
      _id: wallet._id,
      balance: wallet.balance,
      currency: wallet.currency,
      status: wallet.status,
      autoTopup: wallet.autoTopup,
    },
    data: {
      walletId: wallet._id,
      balance: wallet.balance,
      currency: wallet.currency,
      status: wallet.status,
      autoTopup: wallet.autoTopup,
    },
  });
};

/**
 * Get paginated transaction/ledger history for user's wallet
 * @route GET /api/v2/wallet/transactions
 */
export const getWalletTransactions = async (req, res) => {
  const userId = requireAuthenticatedUserId(req);
  const { page, limit } = req.query;

  const result = await walletService.getTransactionHistory(userId, { page, limit });

  return res.status(StatusCodes.OK).json({
    success: true,
    data: result,
  });
};

/**
 * Initiate wallet funding via a selected gateway (Razorpay or Stripe)
 * @route POST /api/v2/wallet/topup/initiate
 */
export const initiateTopup = async (req, res) => {
  const userId = requireAuthenticatedUserId(req);
  const { amount, currency, gateway } = req.body;

  const result = await walletFundingService.initiateFunding({
    userId,
    amount,
    currency,
    gateway,
  });

  return res.status(StatusCodes.CREATED).json({
    success: true,
    message: "Wallet funding initiated",
    ...result,
    data: result,
  });
};

/**
 * Cryptographically verify Razorpay payment and credit wallet
 * @route POST /api/v2/wallet/topup/verify-razorpay
 */
export const verifyRazorpayTopup = async (req, res) => {
  const userId = requireAuthenticatedUserId(req);
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;

  const result = await walletFundingService.verifyRazorpayTopup({
    userId,
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
  });

  return res.status(StatusCodes.OK).json({
    success: true,
    message: "Wallet successfully credited",
    newBalance: result.wallet.balance,
    wallet: result.wallet,
    data: {
      balance: result.wallet.balance,
      currency: result.wallet.currency,
      transactionId: result.transaction._id,
      ledgerId: result.ledger?._id,
    },
  });
};

/**
 * Verify Stripe PaymentIntent with Stripe API and credit wallet
 * @route POST /api/v2/wallet/fund/stripe/verify
 * @route POST /api/v2/wallet/topup/verify-stripe
 */
export const verifyStripeTopup = async (req, res) => {
  const userId = requireAuthenticatedUserId(req);
  const { paymentIntentId, transactionId } = req.body;

  const result = await walletFundingService.verifyStripeTopup({
    userId,
    paymentIntentId,
    transactionId,
  });

  return res.status(StatusCodes.OK).json({
    success: true,
    message: "Wallet successfully credited",
    newBalance: result.wallet.balance,
    wallet: result.wallet,
    data: {
      balance: result.wallet.balance,
      currency: result.wallet.currency,
      transactionId: result.transaction._id,
      ledgerId: result.ledger?._id,
    },
  });
};
