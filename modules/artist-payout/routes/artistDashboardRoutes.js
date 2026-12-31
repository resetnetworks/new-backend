import express from "express";
import {
  getArtistBalance,
  getArtistLedger,
  getArtistPayouts,
} from "../controllers/artistDashboardController.js";

import { authenticateUser } from "../../../middleware/authenticate.js";
import { authorizeRoles } from "../../../middleware/authorize.js";
import { injectWorkspaceContext } from "../../../middleware/injectWorkspaceContext.js";

const router = express.Router();

router.get("/balance", authenticateUser, injectWorkspaceContext("viewPayments"), authorizeRoles("artist"), getArtistBalance);
router.get("/ledger", authenticateUser, injectWorkspaceContext("viewPayments"), authorizeRoles("artist"), getArtistLedger);
router.get("/payouts", authenticateUser, injectWorkspaceContext("viewPayments"), authorizeRoles("artist"), getArtistPayouts);

export default router;
