import "./config.js";
import express from "express";
import cors from "cors";
import morgan from "morgan";
import multer from "multer";
import swaggerUi from "swagger-ui-express";
import { applyCategoryDocs } from "./src/docs/categories.js";
import { applyRouteGroups } from "./src/docs/routeGroups.js";
import { applyCrmAiDocs } from "./src/docs/crmAi.js";
import { applyCrmCustomerAiDocs } from "./src/docs/crmCustomerAi.js";
import { applyStorefrontDocs } from "./src/docs/storefront.js";
import { applyMcpDocs } from "./src/docs/mcp.js";
import { promises as fs } from "fs";
import path from "path";
import userRoutes from "./src/routes/user.js";
import googleAuthRoutes from "./src/routes/googleAuth.js";
import categoryRoutes from "./src/routes/category.js";
import subCategoryRoutes from "./src/routes/sub-category.js";
import productRoutes from "./src/routes/product.js";
import productArRoutes from "./src/routes/productAr.js";
import blogRoutes from "./src/routes/blog.js";
import phonePeGatewayRoutes from "./src/routes/phonepegatway.js";
import orderRoutes from "./src/routes/orders.js";
import SendWhatsAppMessage from "./src/routes/sendWhatsppMessage.js";
import SendEmail from "./src/routes/sendEmail.js";
import Subscritions from "./src/routes/subscribe.js";
import Coupons from "./src/routes/coupon.js";
import SoftenerHydRoutes from "./src/routes/SoftenersHyd.js";
import metaWhatsAppWebhookRoutes from "./src/routes/whatsappMetaWebhook.js";
import socialMetaWebhookRoutes from "./src/routes/socialMetaWebhook.js";
import socialAudioStreamRoutes from "./src/routes/socialAudioStream.js";
import socialMetaOAuthRoutes, {
  metaOAuthCallbackRoutes,
} from "./src/routes/socialMetaOAuth.js";
import socialYoutubeRoutes, {
  youtubeCallbackRoutes,
} from "./src/routes/socialYoutube.js";
import invoiceRoutes from "./src/routes/crm/invoice.js";
import publicInvoiceRoutes from "./src/routes/publicInvoice.js";
import paymentLinkRoutes from "./src/routes/crm/paymentLink.js";
import AdminUserRoutes from "./src/routes/crm/adminUser.js";
import AdminCategoryRoutes from "./src/routes/crm/category.js";
import AquaStock from "./src/routes/crm/stock.js";
import AdminCustomerRoutes from "./src/routes/crm/customer.js";
import CustomerProfileRoutes from "./src/routes/crm/customerProfile.js";
import AdminQuotationRoutes from "./src/routes/crm/quotation.js";
import CRMOrderRoutes from "./src/routes/crm/order.js";
import CRMNotificationRoutes from "./src/routes/crm/notifications.js";
import CRMEasyInvoiceDraftRoutes from "./src/routes/crm/easyInvoiceDrafts.js";
import CRMEcommerceOrderRoutes from "./src/routes/crm/ecommerceOrders.js";
import CRMLeadRoutes from "./src/routes/crm/lead.js";
import CRMActivityRoutes from "./src/routes/crm/activity.js";
import CRMDealRoutes from "./src/routes/crm/deal.js";
import CRMSocialPostRoutes from "./src/routes/crm/socialPosts.js";
import WhatsappOperations from "./src/controllers/sendWhatsapp.js";
import AccessControlRoutes from "./src/routes/crm/accessControl.js";
import AdminCouponRoutes from "./src/routes/crm/coupons.js";
import ReferralRoutes from "./src/routes/referrals.js";
import AdminReferralRoutes from "./src/routes/crm/referrals.js";
import CheckoutRoutes from "./src/routes/checkout.js";
import PaymentRoutes from "./src/routes/payments.js";
import OfflinePaymentRoutes from "./src/routes/offlinePayments.js";
import PreInvoiceRoutes from "./src/routes/crm/preInvoice.js";
import AdminPaymentRoutes from "./src/routes/crm/payments.js";
import SeoRoutes from "./src/routes/seo.js";
import AdminSeoRoutes from "./src/routes/crm/seo.js";
import ServiceReminderRoutes from "./src/routes/serviceReminders.js";
import invoiceReportRoutes from "./src/routes/invoiceReports.js";
import AnalyticsRoutes from "./src/routes/analytics.js";
import MerchantFeedRoutes from "./src/routes/merchantFeed.js";
import PublicLeadRoutes from "./src/routes/publicLeads.js";
import StorefrontRoutes from "./src/routes/storefront.js";
import CRMWhatsAppRoutes from "./src/routes/crm/whatsapp.js";
import AIRoutes from "./src/routes/ai.js";
import CRMAIRoutes from "./src/routes/crm/ai.js";
import CRMScheduledJobRoutes from "./src/routes/crm/scheduledJobs.js";
import CRMAquaEnvRoutes from "./src/routes/crm/aquaEnv.js";
import CRMContentAutomationRoutes from "./src/routes/crm/contentAutomation.js";
import CRMTransitRoutes from "./src/routes/crm/transit.js";
import McpRoutes, { mcpOAuthRouter } from "./src/routes/mcp.js";
import { jsonErrorHandler } from "./src/middleware/jsonErrors.js";

const app = express();

// Behind a reverse proxy/load balancer, set TRUST_PROXY to the number of
// proxy hops (usually 1) so req.ip is the real client IP. Per-IP limits
// (storefront AI quota, rate limiters) depend on it.
if (process.env.TRUST_PROXY) {
  const hops = Number(process.env.TRUST_PROXY);
  app.set(
    "trust proxy",
    Number.isInteger(hops) ? hops : process.env.TRUST_PROXY,
  );
}

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
});

const BASE = process.env.WHATSAPPAPI;
const KEY = process.env.WHATSAPPAPIKEY;

// Aquakart MCP server (ChatGPT/Claude connectors) and its OAuth endpoints.
// Mounted before the global body parsers so it enforces its own limits.
app.use(mcpOAuthRouter);
app.use("/v1/mcp", McpRoutes);

app.use(
  express.json({
    limit: "50mb",
    verify: (req, _res, buffer) => {
      if (
        req.originalUrl?.startsWith("/v1/whatsapp/webhook/meta") ||
        req.originalUrl?.startsWith("/v1/social/meta/webhook")
      ) {
        req.rawBody = Buffer.from(buffer);
      }
    },
  }),
);
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Meta (Instagram) webhook: unauthenticated, signature-checked, and mounted
// before the request logger because the verify token is in the query string.
app.use("/v1/social/meta/webhook", socialMetaWebhookRoutes);
// Meta OAuth callback (Connect Instagram): public, before the request logger
// because ?code&state are in the query string. Only /callback is handled.
app.use("/v1/social/meta", metaOAuthCallbackRoutes);
// Google OAuth callback (Connect YouTube): public, before the request logger
// for the same reason. Only /callback is handled.
app.use("/v1/social/youtube", youtubeCallbackRoutes);
// Audio Library playback: public with a short-lived signed link (signature in
// the query string), so it is mounted before the request logger too.
app.use("/v1/social/audio", socialAudioStreamRoutes);

const corsOptions = {
  origin: [
    "http://localhost:3000",
    "https://admin.aquakart.co.in",
    "https://aquakart.co.in",
    "https://www.aquakart.co.in",
    "http://localhost:4000",
    "http://localhost:5173",
  ],
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Aquakart-Session",
    "Idempotency-Key",
    "X-Admin-Bootstrap-Key",
  ],
  credentials: true,
};

app.use(cors(corsOptions));
app.use(morgan("tiny"));

app.get("/v1", (req, res) => {
  res.json({ status: "Hello Aquakart v1" });
});

app.get("/v1/status", (req, res) => {
  res.json({ status: "active" });
});

app.post("/v1", (req, res) => {
  const data = req.body;
  console.log("res", data);
  res.status(200).json(data);
});

app.use("/v1/whatsapp/webhook/meta", metaWhatsAppWebhookRoutes);
// Meta OAuth for staff: /authorize, /status, /test (settings.* permissions).
app.use("/v1/social/meta", socialMetaOAuthRoutes);
// Connect YouTube for staff: /authorize, /status, /test, /disconnect.
app.use("/v1/social/youtube", socialYoutubeRoutes);

app.use("/v1", googleAuthRoutes);
app.use("/v1", userRoutes);
app.use("/v1", categoryRoutes);
app.use("/v1", subCategoryRoutes);
app.use("/v1", productRoutes);
app.use("/v1", productArRoutes);
app.use("/v1", blogRoutes);
app.use("/v1", phonePeGatewayRoutes);
app.use("/v1", orderRoutes);
app.use("/v1", Coupons);
app.use("/v1/referrals", ReferralRoutes);
app.use("/v1/checkout", CheckoutRoutes);
app.use("/v1", OfflinePaymentRoutes);
app.use("/v1", PaymentRoutes);
app.use("/v1", SoftenerHydRoutes);
app.use("/v1/notify", SendWhatsAppMessage);
app.use("/v1/email", SendEmail);
app.use("/v1/subscription", Subscritions);
app.use("/v1/seo", SeoRoutes);
app.use("/v1/service-reminders", ServiceReminderRoutes);
app.use("/v1/analytics", AnalyticsRoutes);
app.use("/v1/merchant", MerchantFeedRoutes);
app.use("/v1/leads", PublicLeadRoutes);
app.use("/v1/storefront", StorefrontRoutes);
app.use("/v1/ai", AIRoutes);

app.use("/v1/invoices/report", invoiceReportRoutes);
app.use("/v1/crm", invoiceRoutes);
app.use("/v1/invoices/public", publicInvoiceRoutes);
app.use("/v1/crm", paymentLinkRoutes);
app.use("/v1/crm", AquaStock);
app.use("/v1/crm/user", AdminUserRoutes);
app.use("/v1/crm/customers", AdminCustomerRoutes);
app.use("/v1/crm/customer-profiles", CustomerProfileRoutes);
app.use("/v1/crm", PreInvoiceRoutes);
app.use("/v1/crm/quotations", AdminQuotationRoutes);
app.use("/v1/crm/orders", CRMOrderRoutes);
app.use("/v1/crm/notifications", CRMNotificationRoutes);
app.use("/v1/crm/easy-invoice-drafts", CRMEasyInvoiceDraftRoutes);
app.use("/v1/crm/ecom-orders", CRMEcommerceOrderRoutes);
app.use("/v1/crm/leads", CRMLeadRoutes);
app.use("/v1/crm/activities", CRMActivityRoutes);
app.use("/v1/crm/deals", CRMDealRoutes);
app.use("/v1/crm/social-posts", CRMSocialPostRoutes);
app.use("/v1/crm/whatsapp", CRMWhatsAppRoutes);
app.use("/v1/crm/ai", CRMAIRoutes);
app.use("/v1/crm/jobs", CRMScheduledJobRoutes);
app.use("/v1/crm/env", CRMAquaEnvRoutes);
app.use("/v1/crm/content-automation", CRMContentAutomationRoutes);
app.use("/v1/crm/transit", CRMTransitRoutes);
app.use("/v1/admin", AccessControlRoutes);
app.use("/v1/admin/coupons", AdminCouponRoutes);
app.use("/v1/admin", AdminReferralRoutes);
app.use("/v1/admin", AdminPaymentRoutes);
app.use("/v1/admin/seo", AdminSeoRoutes);

app.post(
  "/v1/notify/send-whatsappp",
  WhatsappOperations.sendWhatsAppPostMethod,
);

// JSON instead of Express's HTML page for body-parser/multer/other errors.
app.use(jsonErrorHandler);

const swaggerSetup = async () => {
  try {
    const swaggerPath = path.resolve("./swagger-output.json");
    const swaggerData = await fs.readFile(swaggerPath, "utf8");
    const swaggerDocument = await applyRouteGroups(
      applyMcpDocs(
        applyStorefrontDocs(
          applyCrmCustomerAiDocs(
            applyCrmAiDocs(applyCategoryDocs(JSON.parse(swaggerData))),
          ),
        ),
      ),
    );

    app.use(
      "/v1/api-docs",
      swaggerUi.serve,
      swaggerUi.setup(swaggerDocument, {
        swaggerOptions: {
          tagsSorter: "alpha",
          operationsSorter: "alpha",
          docExpansion: "none",
        },
      }),
    );
  } catch (error) {
    console.error("Error loading Swagger JSON:", error);
  }
};

swaggerSetup();

export default app;
