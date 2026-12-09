import express from "express";
import { authenticateUser } from "../../../middleware/authenticate.js";
import {
  getWalletBalance,
  getWalletTransactions,
  initiateTopup,
  verifyRazorpayTopup,
  verifyStripeTopup,
} from "../controllers/wallet.controller.js";
import { createWalletSubscription } from "../controllers/walletSubscription.controller.js";

const router = express.Router();

router.get("/", authenticateUser, getWalletBalance);
router.get("/balance", authenticateUser, getWalletBalance);
router.get("/transactions", authenticateUser, getWalletTransactions);

router.post("/fund", authenticateUser, initiateTopup);
router.post("/topup/initiate", authenticateUser, initiateTopup);

router.post("/fund/razorpay/verify", authenticateUser, verifyRazorpayTopup);
router.post("/topup/verify-razorpay", authenticateUser, verifyRazorpayTopup);

router.post("/fund/stripe/verify", authenticateUser, verifyStripeTopup);
router.post("/topup/verify-stripe", authenticateUser, verifyStripeTopup);

router.post("/subscribe/artist/:artistId", authenticateUser, createWalletSubscription);

export default router;
