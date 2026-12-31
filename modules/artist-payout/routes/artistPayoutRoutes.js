import express from "express";
import { requestPayout } from "../controllers/artistPayoutController.js";
import { authenticateUser } from "../../../middleware/authenticate.js";
import { authorizeRoles } from "../../../middleware/authorize.js";
import { injectWorkspaceContext } from "../../../middleware/injectWorkspaceContext.js";

const router = express.Router();

router.post(
  "/payouts/request",
  authenticateUser,
  injectWorkspaceContext("viewPayments"),
  authorizeRoles("artist"),
  requestPayout
);

export default router;
