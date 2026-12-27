import mongoose from "mongoose";
import AquaInvoice from "../models/crm/invoice.js";
import InvoiceAccessToken from "../models/invoiceAccessToken.js";
import NotificationLog from "../models/crm/notificationLog.js";
import sendEmail from "../notifications/email/send-email.js";
import {
  getWhatsAppInvoiceSharingStatus,
  shareInvoiceByWhatsApp,
} from "../services/invoiceSharing/whatsappInvoiceSharing.js";
import { enrichUserFromInvoices } from "../services/invoiceUserEnrichment.js";
import invoiceAccessEmail from "../utils/emailTemplates/invoiceAccessEmail.js";
import {
  buildInvoiceEmailAudit,
  buildDirectInvoiceEmailFields,
  buildEmailDeliveryDedupeKey,
  classifyInvoiceAccessScope,
  createOpaqueToken,
  getInvoiceEmail,
  getInvoiceProductPriceTotal,
  getInvoiceOwnershipState,
  hashAuditValue,
  hashToken,
  maskEmail,
  normalizeIndianPhone,
  signInvoiceAccessToken,
  toInvoicePreview,
  validateEmail,
  verifyInvoiceAccessToken,
} from "../utils/invoiceAccess.js";
import {
  customerWhatsAppPhone,
  isSamePhone,
  maskPhone,
} from "../utils/customerPhone.js";

const GENERIC_LOOKUP_MESSAGE =
  "If matching invoices are available, you can continue securely with your verified Google account.";
const INVOICE_QUERY_TIMEOUT_MS = 3_000;
const MAX_INVOICES_PER_LOOKUP = 50;

const findInvoicesByPhone = async (phoneNormalized) => {
  const indexedMatches = await AquaInvoice.find({
    customerPhoneNormalized: phoneNormalized,
  })
    .sort({ createdAt: -1 })
    .limit(MAX_INVOICES_PER_LOOKUP)
    .maxTimeMS(INVOICE_QUERY_TIMEOUT_MS)
    .lean();

  if (indexedMatches.length) return indexedMatches;

  return AquaInvoice.find({
    $or: [
      { customerPhoneNormalized: phoneNormalized },
      { "customerDetails.phone": phoneNormalized },
      { "customerDetails.phone": Number(phoneNormalized) },
    ],
  })
    .sort({ createdAt: -1 })
    .limit(MAX_INVOICES_PER_LOOKUP)
    .maxTimeMS(INVOICE_QUERY_TIMEOUT_MS)
    .lean();
};

const getCustomerName = (invoices = []) =>
  invoices.find((invoice) => invoice.customerDetails?.name)?.customerDetails
    ?.name || "Customer";

const getFirstInvoiceEmail = (invoices = []) => {
  const invoiceWithEmail = invoices.find((invoice) => getInvoiceEmail(invoice));
  return invoiceWithEmail ? getInvoiceEmail(invoiceWithEmail) : "";
};

const accessExpiryMinutes = () => {
  const configured = Number(
    process.env.INVOICE_ACCESS_TOKEN_EXPIRY_MINUTES || 15,
  );
  return Number.isFinite(configured) && configured > 0 ? configured : 15;
};

const formatInvoiceDate = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "long",
    year: "numeric",
  }).format(date);
};

const formatInvoiceTotal = (invoice) => {
  const total = getInvoiceProductPriceTotal(invoice);
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(total);
};

const createEmailAccess = async ({
  invoices,
  phoneNormalized,
  recipientEmail,
  req,
  purpose,
  firebaseUid,
  notificationLogId,
}) => {
  const email = validateEmail(recipientEmail || getFirstInvoiceEmail(invoices));
  if (!email) {
    const error = new Error("Enter a valid delivery email address");
    error.statusCode = 400;
    throw error;
  }

  const token = createOpaqueToken();
  const expiresInMinutes = accessExpiryMinutes();
  await InvoiceAccessToken.create({
    tokenHash: hashToken(token),
    phoneNormalized,
    emailNormalized: email,
    invoiceIds: invoices.map((invoice) => invoice._id),
    purpose,
    expiresAt: new Date(Date.now() + expiresInMinutes * 60 * 1000),
    requestIpHash: hashAuditValue(req.ip),
    userAgentHash: hashAuditValue(req.get("user-agent")),
  });

  const frontendUrl = (
    process.env.FRONTEND_PUBLIC_URL ||
    process.env.FRONTEND_URL ||
    "https://aquakart.co.in"
  ).replace(/\/$/, "");
  const accessUrl = `${frontendUrl}/invoice/access?token=${encodeURIComponent(token)}`;
  const invoice = invoices.length === 1 ? invoices[0] : null;
  const invoiceNo = invoice?.invoiceNo || "";
  const template = invoiceAccessEmail({
    customerName: getCustomerName(invoices),
    invoiceCount: invoices.length,
    accessUrl,
    invoiceNo,
    invoiceDate: invoice
      ? formatInvoiceDate(invoice.date || invoice.createdAt)
      : "",
    invoiceTotal: invoice ? formatInvoiceTotal(invoice) : "",
  });

  let logId = notificationLogId;
  if (!logId) {
    const log = await NotificationLog.create({
      invoiceId: invoice?._id,
      channel: "email",
      recipientMasked: maskEmail(email),
      template: invoiceNo ? "invoice-delivery" : "invoice-access",
      message: template.subject,
      status: "pending",
      firebaseUid,
      requestIpHash: hashAuditValue(req.ip),
    });
    logId = log._id;
  }

  const delivery = await sendEmail({
    email,
    subject: template.subject,
    message: template.text,
    content: template.html,
  });

  await NotificationLog.findByIdAndUpdate(logId, {
    $set: {
      status: delivery.success ? "sent" : "failed",
      providerMessageId: delivery.messageId,
      errorCode: delivery.code,
      response: delivery.success ? undefined : "Provider delivery failed",
    },
  });

  if (!delivery.success) {
    await InvoiceAccessToken.deleteOne({ tokenHash: hashToken(token) });
    const error = new Error("We could not send the invoice right now");
    error.statusCode = delivery.code === "EMAIL_NOT_CONFIGURED" ? 503 : 502;
    throw error;
  }

  return { email, expiresInMinutes };
};

const lookup = async (req, res) => {
  const phone = normalizeIndianPhone(req.body?.phone);
  if (!phone) {
    return res.status(400).json({
      success: false,
      message: "Enter a valid 10-digit Indian mobile number",
    });
  }

  return res.status(200).json({
    success: true,
    authenticated: Boolean(req.firebaseUser?.uid),
    message: GENERIC_LOOKUP_MESSAGE,
  });
};

const requestAccess = async (req, res) => {
  const phone = normalizeIndianPhone(req.body?.phone);
  if (!phone) {
    return res.status(400).json({
      success: false,
      message: "Enter a valid 10-digit Indian mobile number",
    });
  }

  try {
    const invoices = await findInvoicesByPhone(phone);
    if (invoices.length && getFirstInvoiceEmail(invoices)) {
      await createEmailAccess({
        invoices,
        phoneNormalized: phone,
        req,
        purpose: "invoice-list",
      });
    }
  } catch (error) {
    console.error("Invoice access delivery failed:", error.statusCode || 500);
  }

  return res.status(202).json({
    success: true,
    message: "If invoices are available, a secure link will be sent.",
  });
};

const exchange = async (req, res) => {
  try {
    const token = String(req.body?.token || "");
    if (!token) {
      return res
        .status(400)
        .json({ success: false, message: "Token is required" });
    }
    const record = await InvoiceAccessToken.findOneAndUpdate(
      {
        tokenHash: hashToken(token),
        consumedAt: null,
        expiresAt: { $gt: new Date() },
      },
      { $set: { consumedAt: new Date() } },
      { new: true },
    ).lean();
    if (!record) {
      return res.status(401).json({
        success: false,
        message: "This invoice link is invalid, expired or already used",
      });
    }
    const accessToken = signInvoiceAccessToken({
      invoiceIds: record.invoiceIds,
      email: record.emailNormalized,
      grant: record.purpose === "invoice-delivery" ? "delivery" : "owner",
    });
    return res
      .status(200)
      .json({ success: true, accessToken, expiresIn: 1800 });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Unable to verify invoice access",
    });
  }
};

const getEmailStatus = (invoice, verifiedEmail) => {
  const invoiceEmail = getInvoiceEmail(invoice);
  if (!invoiceEmail) return "missing";
  return invoiceEmail === verifiedEmail ? "matches" : "different";
};

const toSummary = (invoice, identity = {}) => {
  const ownershipState = getInvoiceOwnershipState(invoice, identity);
  return {
    id: String(invoice._id),
    invoiceNo: invoice.invoiceNo || String(invoice._id),
    date: invoice.date || invoice.createdAt,
    paidStatus: invoice.paidStatus || "Not available",
    itemCount: invoice.products?.length || 0,
    total_price: getInvoiceProductPriceTotal(invoice),
    emailStatus: getEmailStatus(invoice, validateEmail(identity.email)),
    maskedExistingEmail: maskEmail(getInvoiceEmail(invoice)),
    claimRequired: ["email-missing", "email-different"].includes(
      ownershipState,
    ),
    canView: ["owned", "email-match"].includes(ownershipState),
    whatsapp: getWhatsAppInvoiceSharingStatus(),
  };
};

const bindMatchingInvoice = async (invoice, firebaseUser) => {
  const state = getInvoiceOwnershipState(invoice, firebaseUser);
  if (state !== "email-match") return { invoice, state };

  const existingFirebaseUid = String(invoice.firebaseUid || "");
  const ownershipFilter = existingFirebaseUid
    ? { firebaseUid: existingFirebaseUid }
    : {
        $or: [
          { firebaseUid: { $exists: false } },
          { firebaseUid: null },
          { firebaseUid: "" },
        ],
      };

  const linked = await AquaInvoice.findOneAndUpdate(
    {
      _id: invoice._id,
      ...ownershipFilter,
    },
    {
      $set: {
        firebaseUid: firebaseUser.uid,
        customerEmailNormalized: firebaseUser.email,
        aquakartOnlineUser: true,
      },
    },
    { new: true },
  ).lean();

  if (linked) return { invoice: linked, state: "owned" };
  const latest = await AquaInvoice.findById(invoice._id).lean();
  return {
    invoice: latest,
    state: getInvoiceOwnershipState(latest, firebaseUser),
  };
};

const prepareDirectInvoice = async (invoice, firebaseUser, req) => {
  const previousEmail = getInvoiceEmail(invoice);
  const verifiedEmail = validateEmail(firebaseUser.email);
  const existingFirebaseUid = String(invoice.firebaseUid || "");
  if (existingFirebaseUid && existingFirebaseUid !== firebaseUser.uid) {
    return invoice;
  }
  if (previousEmail && previousEmail !== verifiedEmail) return invoice;

  const emailFields = buildDirectInvoiceEmailFields(invoice, verifiedEmail);
  const ownershipFields = {
    firebaseUid: firebaseUser.uid,
    aquakartOnlineUser: true,
    ...emailFields,
  };
  const update = { $set: ownershipFields };

  if (Object.keys(emailFields).length) {
    update.$push = {
      emailUpdateAudit: buildInvoiceEmailAudit({
        previousEmail,
        newEmail: verifiedEmail,
        firebaseUid: firebaseUser.uid,
        requestIp: req.ip,
        userAgent: req.get("user-agent"),
      }),
    };
  }

  return AquaInvoice.findByIdAndUpdate(invoice._id, update, {
    new: true,
  }).lean();
};

const loginAccess = async (req, res) => {
  try {
    const phone = normalizeIndianPhone(req.body?.phone);
    if (!phone) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid 10-digit Indian mobile number",
      });
    }

    const invoices = await findInvoicesByPhone(phone);
    const { firebaseUser } = req;
    const customerEmail = validateEmail(req.user?.email);
    const evaluated = await Promise.all(
      invoices.map((invoice) => bindMatchingInvoice(invoice, firebaseUser)),
    );
    const accessible = evaluated.filter(
      ({ state, invoice }) => invoice && state !== "restricted",
    );

    if (!accessible.length) {
      return res.status(200).json({
        success: true,
        found: false,
        invoiceCount: 0,
        invoices: [],
        message:
          "We could not verify invoices for those details. Check the number and try again.",
      });
    }

    const ownedInvoices = evaluated
      .filter(({ state, invoice }) => invoice && state === "owned")
      .map(({ invoice }) => invoice);
    await enrichUserFromInvoices({
      firebaseUser,
      invoices: ownedInvoices,
    });

    const accessToken = signInvoiceAccessToken({
      invoiceIds: accessible.map(({ invoice }) => invoice._id),
      email: firebaseUser.email,
      firebaseUid: firebaseUser.uid,
    });
    const invoiceSummaries = accessible.map(({ invoice }) =>
      toSummary(invoice, firebaseUser),
    );
    const directlyViewable = invoiceSummaries.filter(
      (invoice) => invoice.canView,
    );

    return res.status(200).json({
      success: true,
      authenticated: true,
      found: true,
      accessToken,
      expiresIn: 1800,
      invoiceCount: invoiceSummaries.length,
      invoices: invoiceSummaries,
      redirectInvoiceId:
        invoiceSummaries.length === 1 && directlyViewable.length === 1
          ? invoiceSummaries[0].id
          : undefined,
      user: {
        firebaseUid: firebaseUser.uid,
        email: firebaseUser.email,
        name: firebaseUser.name,
        photoURL: firebaseUser.picture,
        customerEmailStatus: !customerEmail
          ? "missing"
          : customerEmail === firebaseUser.email
            ? "matches"
            : "different",
        maskedCustomerEmail: maskEmail(customerEmail),
      },
      message:
        invoiceSummaries.length === 1
          ? "We found 1 invoice. Confirm its email before sharing."
          : `We found ${invoiceSummaries.length} invoices. Confirm an invoice email before sharing.`,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Unable to open invoices with Google",
    });
  }
};

const PHONE_REQUIRED = {
  success: false,
  code: "PHONE_REQUIRED",
  message: "Enter the phone number on this invoice to open it",
};

const loginDirectAccess = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }

    const invoice = await AquaInvoice.findById(id)
      .maxTimeMS(INVOICE_QUERY_TIMEOUT_MS)
      .lean();
    if (!invoice) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }

    const { firebaseUser } = req;
    // Any Google account would get past the phone lock otherwise. Invoices
    // without a phone have no lock to pass, so Google sign-in opens those.
    if (
      customerWhatsAppPhone(invoice.customerDetails) &&
      !["owned", "email-match"].includes(
        getInvoiceOwnershipState(invoice, firebaseUser),
      )
    ) {
      return res.status(403).json(PHONE_REQUIRED);
    }
    const accessibleInvoice = await prepareDirectInvoice(
      invoice,
      firebaseUser,
      req,
    );

    await enrichUserFromInvoices({
      firebaseUser,
      invoices: [accessibleInvoice],
    });

    const accessToken = signInvoiceAccessToken({
      invoiceIds: [accessibleInvoice._id],
      email: firebaseUser.email,
      firebaseUid: firebaseUser.uid,
      grant: "direct",
    });

    return res.status(200).json({
      success: true,
      authenticated: true,
      accessToken,
      expiresIn: 1800,
      redirectInvoiceId: String(accessibleInvoice._id),
      invoice: toSummary(accessibleInvoice, firebaseUser),
      message: "Invoice opened with your verified Google account.",
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Unable to open this invoice with Google",
    });
  }
};

const invoiceIdIsAllowed = (id, access) =>
  classifyInvoiceAccessScope(id, access.invoiceIds) === "allowed";

const canReadInvoice = (invoice, access) => {
  if (["delivery", "direct"].includes(access.grant)) return true;
  if (access.firebaseUid) {
    return String(invoice.firebaseUid || "") === String(access.firebaseUid);
  }
  return getInvoiceEmail(invoice) === validateEmail(access.email);
};

const list = async (req, res) => {
  const invoices = await AquaInvoice.find({
    _id: { $in: req.invoiceAccess.invoiceIds },
  })
    .sort({ createdAt: -1 })
    .lean();
  return res.status(200).json({
    success: true,
    verifiedEmail: validateEmail(req.invoiceAccess.email),
    invoices: invoices.map((invoice) =>
      toSummary(invoice, {
        firebaseUid: req.invoiceAccess.firebaseUid,
        email: req.invoiceAccess.email,
      }),
    ),
  });
};

// Logged-out quick view (no access token). Non-personal fields only; see
// toInvoicePreview. Rate limited in the route because ids are guessable.
const previewById = async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id) || !/^[a-f\d]{24}$/i.test(id)) {
    return res
      .status(404)
      .json({ success: false, message: "Invoice not found" });
  }
  const invoice = await AquaInvoice.findById(id)
    .select(
      "invoiceNo date createdAt paidStatus quotation po gst customerDetails.name customerDetails.phone customerDetails.phoneInternational products.productName products.productQuantity products.productPrice",
    )
    .lean();
  if (!invoice) {
    return res
      .status(404)
      .json({ success: false, message: "Invoice not found" });
  }
  return res.status(200).json({
    success: true,
    preview: {
      ...toInvoicePreview(invoice),
      phoneHint: maskPhone(customerWhatsAppPhone(invoice.customerDetails)),
    },
  });
};

const isInvoiceId = (id) => /^[a-f\d]{24}$/i.test(String(id || ""));

// The storefront sends the access token in x-invoice-access when Authorization
// carries a Google token.
const hasInvoiceAccess = (req, id) => {
  const token =
    req.get("x-invoice-access") ||
    (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  try {
    return invoiceIdIsAllowed(id, verifyInvoiceAccessToken(token));
  } catch {
    return false;
  }
};

// The invoice link shows only the quick view; the full phone number on the
// invoice opens the rest. Guesses are limited per invoice in the route.
const unlockById = async (req, res) => {
  const { id } = req.params;
  if (!isInvoiceId(id)) {
    return res
      .status(404)
      .json({ success: false, message: "Invoice not found" });
  }
  try {
    const invoice = await AquaInvoice.findById(id)
      .select("customerDetails.phone customerDetails.phoneInternational")
      .maxTimeMS(INVOICE_QUERY_TIMEOUT_MS)
      .lean();
    if (!invoice) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }
    const phone = customerWhatsAppPhone(invoice.customerDetails);
    if (!isSamePhone(req.body?.phone, phone)) {
      return res.status(403).json({
        success: false,
        message: "That number doesn't match this invoice. Please check it.",
      });
    }
    return res.status(200).json({
      success: true,
      accessToken: signInvoiceAccessToken({
        invoiceIds: [invoice._id],
        email: "",
        grant: "phone",
      }),
      expiresIn: 1800,
    });
  } catch (error) {
    console.error("Invoice unlock failed:", error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: "Unable to open this invoice right now. Please try again.",
    });
  }
};

// Needs an access token for this invoice (phone unlock, Google or email link).
// Internal, ownership and delivery-tracking fields are removed.
const getById = async (req, res) => {
  const { id } = req.params;
  if (!isInvoiceId(id)) {
    return res
      .status(404)
      .json({ success: false, message: "Invoice not found" });
  }
  try {
    const invoice = await AquaInvoice.findById(id)
      .maxTimeMS(INVOICE_QUERY_TIMEOUT_MS)
      .lean();
    if (!invoice) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }
    if (!hasInvoiceAccess(req, id)) return res.status(401).json(PHONE_REQUIRED);
    await AquaInvoice.updateOne(
      { _id: id },
      {
        $inc: { "accessMetrics.openCount": 1 },
        $set: { "accessMetrics.lastOpenedAt": new Date() },
      },
    );
    const safeInvoice = { ...invoice };
    delete safeInvoice.emailUpdateAudit;
    delete safeInvoice.firebaseUid;
    delete safeInvoice.customerPhoneNormalized;
    delete safeInvoice.customerEmailNormalized;
    delete safeInvoice.accessMetrics;
    delete safeInvoice.transitDelivery;
    delete safeInvoice.warrantyRegistration;
    safeInvoice.warrantyEmailRegistered = Boolean(
      invoice.warrantyRegistration?.email,
    );
    return res.status(200).json(safeInvoice);
  } catch (error) {
    console.error("Public invoice load failed:", error.message);
    return res
      .status(500)
      .json({ success: false, message: "Unable to open this invoice" });
  }
};

// Warranty popup on the public invoice page. The first email wins, so someone
// else with the link cannot replace it. The invoice's own email and ownership
// are left alone: having the link doesn't prove the invoice is theirs.
// On the /google route the email comes only from the verified Google token.
const registerWarrantyEmail = async (req, res) => {
  const { id } = req.params;
  if (!isInvoiceId(id)) {
    return res
      .status(404)
      .json({ success: false, message: "Invoice not found" });
  }
  if (!hasInvoiceAccess(req, id)) {
    return res.status(401).json({
      ...PHONE_REQUIRED,
      message: "Please refresh the page and enter your phone number again.",
    });
  }
  const verified = Boolean(req.firebaseUser);
  const submitted = verified ? req.firebaseUser.email : req.body?.email;
  const email = typeof submitted === "string" ? validateEmail(submitted) : "";
  if (!email) {
    return res
      .status(400)
      .json({ success: false, message: "Enter a valid email address" });
  }
  try {
    const registered = await AquaInvoice.findOneAndUpdate(
      {
        _id: id,
        quotation: { $ne: true },
        po: { $ne: true },
        "warrantyRegistration.email": { $in: [null, ""] },
      },
      {
        $set: {
          warrantyRegistration: { email, verified, registeredAt: new Date() },
        },
      },
      { new: true },
    ).lean();
    if (!registered) {
      const existing = await AquaInvoice.findById(id)
        .select("quotation po warrantyRegistration")
        .lean();
      if (!existing || existing.quotation || existing.po) {
        return res
          .status(404)
          .json({ success: false, message: "Invoice not found" });
      }
      if (existing.warrantyRegistration?.email !== email) {
        return res.status(409).json({
          success: false,
          message:
            "An email is already registered for this warranty. Contact support to change it.",
        });
      }
    }
    return res.status(200).json({
      success: true,
      message: "Your email is registered for warranty.",
    });
  } catch (error) {
    console.error("Warranty email registration failed:", error.message);
    return res.status(500).json({
      success: false,
      message: "We could not register your email right now. Please try again.",
    });
  }
};

const updateInvoiceOwnership = async ({
  invoice,
  access,
  emailAction,
  req,
  requireExistingOwner = false,
}) => {
  const verifiedEmail = validateEmail(access.email);
  const firebaseUid = String(access.firebaseUid || "");
  if (!verifiedEmail || !firebaseUid) {
    const error = new Error("A verified Google account is required");
    error.statusCode = 401;
    throw error;
  }

  const previousEmail = getInvoiceEmail(invoice);
  if (emailAction === "keep-existing" && !previousEmail) {
    const error = new Error("This invoice does not have an email to keep");
    error.statusCode = 422;
    throw error;
  }

  const query = { _id: invoice._id };
  if (requireExistingOwner) {
    query.firebaseUid = firebaseUid;
  } else {
    query.$or = [
      { firebaseUid },
      { firebaseUid: { $exists: false } },
      { firebaseUid: null },
      { firebaseUid: "" },
    ];
  }

  const update = {
    $set: {
      firebaseUid,
      aquakartOnlineUser: true,
    },
  };
  if (emailAction === "use-google-email") {
    update.$set["customerDetails.email"] = verifiedEmail;
    update.$set.customerEmailNormalized = verifiedEmail;
    if (previousEmail !== verifiedEmail) {
      update.$push = {
        emailUpdateAudit: buildInvoiceEmailAudit({
          previousEmail,
          newEmail: verifiedEmail,
          firebaseUid,
          requestIp: req.ip,
          userAgent: req.get("user-agent"),
        }),
      };
    }
  }

  const updated = await AquaInvoice.findOneAndUpdate(query, update, {
    new: true,
  }).lean();
  if (!updated) {
    const error = new Error("This invoice belongs to another Google account");
    error.statusCode = 403;
    throw error;
  }
  return updated;
};

const claimById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!invoiceIdIsAllowed(id, req.invoiceAccess)) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }
    const emailAction = String(req.body?.emailAction || "");
    if (!["keep-existing", "use-google-email"].includes(emailAction)) {
      return res.status(400).json({
        success: false,
        message: "Choose whether to keep or update the invoice email",
      });
    }
    const invoice = await AquaInvoice.findById(id).lean();
    if (!invoice) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }
    const updated = await updateInvoiceOwnership({
      invoice,
      access: req.invoiceAccess,
      emailAction,
      req,
    });
    return res.status(200).json({
      success: true,
      invoice: toSummary(updated, {
        firebaseUid: req.invoiceAccess.firebaseUid,
        email: req.invoiceAccess.email,
      }),
      message:
        emailAction === "use-google-email"
          ? "Invoice email updated to your verified Google email."
          : "Invoice connected to your Google account without changing its email.",
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Unable to confirm invoice ownership",
    });
  }
};

const updateEmailById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!invoiceIdIsAllowed(id, req.invoiceAccess)) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }
    if (req.body?.confirm !== true) {
      return res.status(400).json({
        success: false,
        message: "Explicit confirmation is required to update invoice email",
      });
    }
    const invoice = await AquaInvoice.findById(id).lean();
    if (!invoice) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }
    const updated = await updateInvoiceOwnership({
      invoice,
      access: req.invoiceAccess,
      emailAction: "use-google-email",
      req,
      requireExistingOwner: true,
    });
    return res.status(200).json({
      success: true,
      invoice: toSummary(updated, {
        firebaseUid: req.invoiceAccess.firebaseUid,
        email: req.invoiceAccess.email,
      }),
      message: "Invoice email updated to your verified Google email.",
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Unable to update email",
    });
  }
};

const emailById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!invoiceIdIsAllowed(id, req.invoiceAccess)) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }
    const recipientEmail = validateEmail(
      req.body?.recipientEmail || req.invoiceAccess.email,
    );
    if (!recipientEmail) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid delivery email address",
      });
    }
    const invoice = await AquaInvoice.findById(id).lean();
    if (!invoice || !canReadInvoice(invoice, req.invoiceAccess)) {
      return res.status(403).json({
        success: false,
        message: "Confirm this invoice before sharing it",
      });
    }
    if (!req.invoiceAccess.firebaseUid) {
      return res.status(403).json({
        success: false,
        message: "Google authentication is required to share an invoice",
      });
    }

    const dedupeKey = buildEmailDeliveryDedupeKey({
      invoiceId: id,
      firebaseUid: req.invoiceAccess.firebaseUid,
      recipientEmail,
    });
    let pendingLog;
    try {
      pendingLog = await NotificationLog.create({
        invoiceId: invoice._id,
        channel: "email",
        recipientMasked: maskEmail(recipientEmail),
        template: "invoice-delivery",
        message: `Invoice delivery ${invoice.invoiceNo || ""}`.trim(),
        status: "pending",
        firebaseUid: req.invoiceAccess.firebaseUid,
        requestIpHash: hashAuditValue(req.ip),
        dedupeKey,
      });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const existing = await NotificationLog.findOne({ dedupeKey }).lean();
      return res.status(existing?.status === "sent" ? 200 : 409).json({
        success: existing?.status === "sent",
        duplicate: true,
        message:
          existing?.status === "sent"
            ? "This invoice was already emailed recently."
            : "An invoice email is already being processed.",
      });
    }

    const phone = customerWhatsAppPhone(invoice.customerDetails);
    const { email } = await createEmailAccess({
      invoices: [invoice],
      phoneNormalized: phone,
      recipientEmail,
      req,
      purpose: "invoice-delivery",
      firebaseUid: req.invoiceAccess.firebaseUid,
      notificationLogId: pendingLog._id,
    });
    return res.status(202).json({
      success: true,
      message: "Invoice emailed successfully.",
      maskedRecipientEmail: maskEmail(email),
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "We could not send the invoice right now",
    });
  }
};

const whatsappStatusById = async (req, res) => {
  const { id } = req.params;
  if (!invoiceIdIsAllowed(id, req.invoiceAccess)) {
    return res
      .status(404)
      .json({ success: false, message: "Invoice not found" });
  }
  const invoice = await AquaInvoice.findById(id).lean();
  if (!invoice || !canReadInvoice(invoice, req.invoiceAccess)) {
    return res.status(403).json({
      success: false,
      message: "Confirm this invoice before sharing it",
    });
  }
  return res.status(200).json({
    success: true,
    whatsapp: getWhatsAppInvoiceSharingStatus(),
  });
};

const whatsappById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!invoiceIdIsAllowed(id, req.invoiceAccess)) {
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });
    }
    const invoice = await AquaInvoice.findById(id).lean();
    if (!invoice || !canReadInvoice(invoice, req.invoiceAccess)) {
      return res.status(403).json({
        success: false,
        message: "Confirm this invoice before sharing it",
      });
    }
    if (!req.invoiceAccess.firebaseUid) {
      return res.status(403).json({
        success: false,
        message: "Google authentication is required to share an invoice",
      });
    }
    const phone = customerWhatsAppPhone(invoice.customerDetails);
    if (!phone) {
      return res.status(400).json({
        success: false,
        message: "This invoice does not have a valid WhatsApp number",
      });
    }

    const frontendUrl = (
      process.env.FRONTEND_PUBLIC_URL ||
      process.env.FRONTEND_URL ||
      "https://aquakart.co.in"
    ).replace(/\/$/, "");
    const customerUrl = `${frontendUrl}/invoice/${encodeURIComponent(id)}`;
    const log = await NotificationLog.create({
      invoiceId: invoice._id,
      channel: "whatsapp",
      recipientMasked: `******${phone.slice(-4)}`,
      template: "fast2sms-invoice",
      message: `Invoice delivery ${invoice.invoiceNo || ""}`.trim(),
      status: "pending",
      firebaseUid: req.invoiceAccess.firebaseUid,
      requestIpHash: hashAuditValue(req.ip),
    });

    try {
      const delivery = await shareInvoiceByWhatsApp({
        invoice,
        phone,
        customerUrl,
      });
      await NotificationLog.findByIdAndUpdate(log._id, {
        $set: {
          status: "sent",
          providerMessageId:
            delivery.data?.message_id || delivery.data?.request_id,
        },
      });
      return res.status(202).json({
        success: true,
        message: "Invoice sent on WhatsApp successfully.",
        maskedRecipientPhone: `******${phone.slice(-4)}`,
      });
    } catch (error) {
      await NotificationLog.findByIdAndUpdate(log._id, {
        $set: {
          status: "failed",
          errorCode: error.code || "WHATSAPP_DELIVERY_FAILED",
          response: "Provider delivery failed",
        },
      });
      throw error;
    }
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message:
        error.message || "We could not send the invoice on WhatsApp right now",
    });
  }
};

const MAX_MY_INVOICES = 20;

// The signed-in customer's purchases (Aqua's history sidebar): invoices bound to
// their Google account, plus unclaimed ones carrying their verified email, the
// same rule the invoice access flow uses for "owned" / "email-match". Invoices
// claimed by another account never appear. Summaries only: opening one still
// goes through /invoice/:id and its Google verification.
const listMine = async (req, res) => {
  const firebaseUid = String(req.user?.firebaseUid || "");
  // Email is trusted only for Google-verified accounts.
  const email =
    firebaseUid && (req.user?.emailVerified || req.user?.isEmailVerfied)
      ? validateEmail(req.user?.email)
      : "";
  if (!firebaseUid && !email) {
    return res.status(200).json({ success: true, invoices: [] });
  }

  const unclaimed = [
    { firebaseUid: { $exists: false } },
    { firebaseUid: null },
    { firebaseUid: "" },
  ];
  const match = [];
  if (firebaseUid) match.push({ firebaseUid });
  if (email) {
    match.push({
      $and: [
        {
          $or: [
            { customerEmailNormalized: email },
            { "customerDetails.email": email },
            { "gstDetails.gstEmail": email },
          ],
        },
        { $or: unclaimed },
      ],
    });
  }

  try {
    const invoices = await AquaInvoice.find({ $or: match })
      .sort({ date: -1, createdAt: -1 })
      .limit(MAX_MY_INVOICES)
      .maxTimeMS(INVOICE_QUERY_TIMEOUT_MS)
      .lean();
    return res.status(200).json({
      success: true,
      invoices: invoices.map((invoice) => {
        const summary = toSummary(invoice, { firebaseUid, email });
        return {
          id: summary.id,
          invoiceNo: summary.invoiceNo,
          date: summary.date,
          paidStatus: summary.paidStatus,
          itemCount: summary.itemCount,
          total_price: summary.total_price,
          canView: summary.canView,
          items: (invoice.products || [])
            .map((product) => String(product?.productName || "").trim())
            .filter(Boolean)
            .slice(0, 3),
        };
      }),
    });
  } catch (error) {
    console.error("My invoices lookup failed:", error.message);
    return res
      .status(500)
      .json({ success: false, message: "Could not load your purchases" });
  }
};

export default {
  lookup,
  listMine,
  requestAccess,
  exchange,
  loginAccess,
  loginDirectAccess,
  list,
  getById,
  unlockById,
  registerWarrantyEmail,
  previewById,
  claimById,
  updateEmailById,
  emailById,
  whatsappStatusById,
  whatsappById,
};
