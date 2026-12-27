import express from "express";
import { rateLimit } from "express-rate-limit";
import publicInvoiceController from "../controllers/publicInvoice.js";
import requireInvoiceAccess from "../middleware/invoiceAccess.js";
import verifyFirebaseToken from "../middleware/firebaseAuth.js";
import requireGoogleBackendSession from "../middleware/googleSession.js";
import userAuth from "../middleware/user.js";

const router = express.Router();
router.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store, max-age=0");
  next();
});
const limiter = (windowMs, limit) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      success: false,
      message: "Too many requests. Please try again later.",
    },
  });

router.post(
  "/lookup",
  limiter(15 * 60 * 1000, 5),
  verifyFirebaseToken,
  requireGoogleBackendSession,
  publicInvoiceController.lookup,
);
router.post(
  "/request-access",
  limiter(60 * 60 * 1000, 3),
  publicInvoiceController.requestAccess,
);
router.post(
  "/exchange",
  limiter(15 * 60 * 1000, 5),
  publicInvoiceController.exchange,
);
router.post(
  "/login",
  limiter(15 * 60 * 1000, 5),
  verifyFirebaseToken,
  requireGoogleBackendSession,
  publicInvoiceController.loginAccess,
);
router.post(
  "/:id/login",
  limiter(15 * 60 * 1000, 5),
  verifyFirebaseToken,
  publicInvoiceController.loginDirectAccess,
);
// Before "/:id" so "mine" isn't read as an invoice id. Signed-in customer only.
router.get("/mine", userAuth.isLoggedIn, publicInvoiceController.listMine);
router.get("/", requireInvoiceAccess, publicInvoiceController.list);
// Logged-out quick view for the sign-in screen; no access token needed.
// The storefront proxies these from one server IP (and limits each visitor
// itself), so this cap is per caller IP and mainly stops bulk scraping.
router.get(
  "/:id/preview",
  limiter(15 * 60 * 1000, 200),
  publicInvoiceController.previewById,
);
// Six digits are hidden in the quick view's phone hint, so wrong guesses are
// capped per invoice, whoever makes them: 10 an hour.
router.post(
  "/:id/unlock",
  limiter(15 * 60 * 1000, 100),
  rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `invoice:${req.params.id.toLowerCase()}`,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      success: false,
      message: "Too many wrong numbers. Please try again in an hour.",
    },
  }),
  publicInvoiceController.unlockById,
);
// These check the access token themselves. The storefront proxies them from one
// server IP and limits each visitor itself.
router.get(
  "/:id",
  limiter(15 * 60 * 1000, 600),
  publicInvoiceController.getById,
);
router.post(
  "/:id/warranty-email",
  limiter(15 * 60 * 1000, 100),
  publicInvoiceController.registerWarrantyEmail,
);
router.post(
  "/:id/warranty-email/google",
  limiter(15 * 60 * 1000, 100),
  verifyFirebaseToken,
  publicInvoiceController.registerWarrantyEmail,
);
router.post(
  "/:id/claim",
  limiter(15 * 60 * 1000, 5),
  requireInvoiceAccess,
  publicInvoiceController.claimById,
);
router.patch(
  "/:id/email",
  limiter(15 * 60 * 1000, 5),
  requireInvoiceAccess,
  publicInvoiceController.updateEmailById,
);
router.post(
  "/:id/share/email",
  limiter(24 * 60 * 60 * 1000, 3),
  requireInvoiceAccess,
  publicInvoiceController.emailById,
);
router.get(
  "/:id/share/whatsapp",
  requireInvoiceAccess,
  publicInvoiceController.whatsappStatusById,
);
router.post(
  "/:id/share/whatsapp",
  limiter(24 * 60 * 60 * 1000, 3),
  requireInvoiceAccess,
  publicInvoiceController.whatsappById,
);
router.post(
  "/:id/email",
  limiter(24 * 60 * 60 * 1000, 3),
  requireInvoiceAccess,
  publicInvoiceController.emailById,
);

export default router;
