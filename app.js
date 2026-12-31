import "express-async-errors";
import express from "express";
import { fileURLToPath } from "url";

// --------------------
// Security & Core Middleware
// --------------------
import cookieParser from "cookie-parser";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import xssClean from "xss-clean";
import mongoSanitize from "express-mongo-sanitize";

// --------------------
// Logging
// --------------------

import { httpLogger } from "./middleware/http-logger.js";

// --------------------
// Auth & Error Handling
// --------------------
import passport from "./middleware/passport.js";
import notFoundMiddleware from "./middleware/not-found.js";
import errorHandlerMiddleware from "./middleware/errorhandler.js";

// --------------------
// Webhooks
// --------------------
import {
  paypalWebhook,
  razorpayWebhook,
} from "./controllers/webhookController.js";

// --------------------
// API V1 Routes
// --------------------
import userRoutes from "./routes/userRoutes.js";
import songRoutes from "./routes/songRoutes.js";
import albumRoutes from "./routes/albumRoutes.js";
import artistRoutes from "./routes/artistRoutes.js";
import playlistRoutes from "./routes/playlistRoutes.js";
import adminplaylistRoutes from "./routes/adminPlaylist.js";
import searchRoutes from "./routes/searchRoutes.js";
import discoverRoutes from "./routes/discoverRoutes.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import subscriptionRoutes from "./routes/subscriptionRoutes.js";
import streamRoutes from "./modules/stream/stream.routes.js";
import userDashboardRoutes from "./routes/userDashboardRoutes.js";
import artistDashboardRoutes from "./routes/artistDashboardRoutes.js";
import adminDashboardRoutes from "./routes/adminDashboardRoutes.js";
import adminCopyrightRoutes from "./routes/adminCopyrightRoutes.js";

// --------------------
// API V2 Routes
// --------------------
import webhookRoutesv2 from "./modules/payment/routes/webhook.routes.js";
import stripePayment from "./modules/payment/routes/payment.routes.js";

import artistApplicationRoutes from "./modules/artist/routes/artist-application.routes.js";
import adminArtistRoutes from "./modules/artist/routes/artist-application.admin.routes.js";

import uploadRoutes from "./modules/upload/routes/upload.routes.js";
import monetizeRoutes from "./routes/monetizeRoutes.js";

import artistPayoutRoutes from "./modules/artist-payout/routes/artistPayoutRoutes.js";
import adminPayoutRoutes from "./modules/artist-payout/routes/adminPayoutRoutes.js";
import artistRevenueDashboardRoutes from "./modules/artist-payout/routes/artistDashboardRoutes.js";

import workspaceRoutes from "./modules/workspace/workspace.routes.js";
import favoriteArtistRoutes from "./routes/favoriteArtistRoutes.js";

import emailQueueRoute from "./modules/email-services/queue/email.queue.route.js"
import awsEmail from "./modules/email-services/queue/sqs.routes.js"
import audienceRoute from "./modules/audience/audience.routes.js"

import uploadRoutes2 from "./routes/uploadRoutes2.js"

import notificationRoutes from "./modules/notification-service/api/notification.routes.js";

import artistCouponRoutes from "./modules/coupon/coupon.artist.routes.js"
import path from "path";
import migrationRoutes from "./modules/migration/routes/migration.routes.js";


import priceChangeRoutes from "./modules/price-change/routes/paymentRoute.js";
import documentVerificationRoutes from "./modules/document-verification/routes/documentVerification.routes.js";
import { analyticsRoutes } from "./modules/analytics/index.js";
import walletRoutes from "./modules/wallet/routes/wallet.routes.js";
import referralRoutes from "./modules/referral-program/routes/referral.routes.js";

// --------------------
// App Setup
// --------------------
const __filename = fileURLToPath(import.meta.url);


const app = express();
app.use(express.static(path.join(process.cwd(), "public")));

// --------------------
// Rate Limiters
// --------------------
const paymentLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  message: {
    success: false,
    message: "Too many payment attempts. Try again later.",
  },
});

// --------------------
// Global Middleware
// --------------------
app.set("trust proxy", 1);

app.use(
  cors({
    origin: [
      "http://localhost:5173",
      "https://musicreset.com",
      "http://127.0.0.1:5500",
      "https://musicreset-git-artist-reset-networks-projects.vercel.app",
    ],
    credentials: true,
  })
);

// --------------------
// Webhooks (BEFORE body parser)
// --------------------
app.post(
  "/api/webhooks/razorpay",
  express.raw({ type: "application/json" }),
  razorpayWebhook
);

app.post(
  "/api/webhooks/paypal",
  express.raw({ type: "application/json" }),
  paypalWebhook
);

app.use("/api/v2/webhooks", webhookRoutesv2);

app.use(rateLimit({ windowMs: 5 * 60 * 1000, max: 300 }));
app.use(helmet());
// app.use(httpLogger);



// --------------------
// Body & Security Middleware
// --------------------
app.use(cookieParser());
app.use(express.json());
// app.use(morgan("combined"));
app.use(xssClean());
app.use(mongoSanitize());

// --------------------
// Auth
// --------------------
app.use(passport.initialize());

// --------------------
// API V1 Routes
// --------------------
app.use("/api/users", userRoutes);
app.use("/api/songs", songRoutes);
app.use("/api/albums", albumRoutes);
app.use("/api/playlist", playlistRoutes);
app.use("/api/artists", artistRoutes);
app.use("/api/search", searchRoutes);
app.use("/api/discover", discoverRoutes);
app.use("/api/adminPlaylist", adminplaylistRoutes);

app.use("/api/payments", paymentLimiter, paymentRoutes);
app.use("/api/subscriptions", subscriptionRoutes);
app.use("/api/stream", streamRoutes);

app.use("/api/artist/dashboard", artistDashboardRoutes);
app.use("/api/admin/dashboard", adminDashboardRoutes);
app.use("/api/v1/admin/copyright", adminCopyrightRoutes);
app.use("/api/user/dashboard", userDashboardRoutes);

// --------------------
// API V2 Routes
// --------------------
app.use("/api/v2/auth", userRoutes);
app.use("/api/v2/artist", artistApplicationRoutes);
app.use("/api/v2/admin", adminArtistRoutes);

app.use("/api/uploads", uploadRoutes2);
app.use("/api/v2/monetize", monetizeRoutes);

app.use("/api/v2/artist", artistPayoutRoutes);
app.use("/api/v2/admin", adminPayoutRoutes);
app.use("/api/v2/artist", artistRevenueDashboardRoutes);

app.use("/api/workspaces", workspaceRoutes);
app.use("/api/v2/payment", stripePayment);
app.use("/api/favorite-artists", favoriteArtistRoutes);

app.use("/api/queue", emailQueueRoute)
app.use("/api/aws", awsEmail)
app.use("/api/audience", audienceRoute)

app.use("/api/coupon/artist", artistCouponRoutes)

app.use("/api/v2/notifications", notificationRoutes);

app.use("/api/migration", migrationRoutes);

app.use("/api/v2/payment", priceChangeRoutes);
app.use("/api/document-verification", documentVerificationRoutes);
app.use("/api/v2/wallet", walletRoutes);
app.use("/api/v2/referrals", referralRoutes);

// Analytics Pipeline
app.use("/api/v1/analytics", analyticsRoutes);
app.use("/api/analytics", analyticsRoutes);



// --------------------
// 404 & Error Handling
// --------------------
app.use(notFoundMiddleware);
app.use(errorHandlerMiddleware);


// console.log(process.memoryUsage());



export default app;
export { app };