import express from "express";
import { authenticateUser } from "../middleware/authenticate.js";
import {
  createPaypalSubscription,
  createRazorpaySubscription,
  createSetupIntent,
  initiateArtistSubscription,
  cancelArtistSubscription,
} from "../controllers/subscriptionController.js";
import {
  createWalletSubscription,
  getSubscriptionPreference,
  updateSubscriptionPreference,
} from "../modules/wallet/controllers/walletSubscription.controller.js";

const router = express.Router();

// Renewal payment source preferences
router.get("/artist/:artistId/preference", authenticateUser, getSubscriptionPreference);
router.put("/artist/:artistId/preference", authenticateUser, updateSubscriptionPreference);

// Initiate subscription for an artist
router.post(
  "/artist/:artistId",
  authenticateUser,
  createRazorpaySubscription,
);
router.post("/setup-intent", authenticateUser, createSetupIntent);

// routes/userRoutes.js
router.delete("/artist/:artistId", authenticateUser, cancelArtistSubscription);

router.post("/paypal/artist/:artistId", authenticateUser, createPaypalSubscription);
router.post("/wallet/artist/:artistId", authenticateUser, createWalletSubscription);

export default router;
