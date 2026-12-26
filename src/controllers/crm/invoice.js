import mongoose from "mongoose";
import { nanoid } from "nanoid";
import AquaInvoice, {
  stripTransitOwnedFields,
} from "../../models/crm/invoice.js";
import AquaStock from "../../models/crm/stock.js";
import NotificationLog from "../../models/crm/notificationLog.js";
import { deliverInvoiceWithSmsFallback } from "../../services/invoiceSharing/invoiceDelivery.js";
import { sendFast2SmsWhatsAppTemplate } from "../../services/notifications/fast2SmsWhatsApp.js";
import { buildInvoiceViewLinks } from "../../utils/invoiceViews.js";
import { buildInvoiceAutomationEligibilityFilter } from "../../utils/invoiceAutomation.js";

import {
  normalizeInternationalPhone,
  storableCustomerDetails,
  submittedPhone,
} from "../../utils/customerPhone.js";

const INDIAN_CONTACT_REGEX = /^(?:\+91|91)?[6-9]\d{9}$/;
const normalizeIndianPhone = (phone) =>
  String(phone || "")
    .replace(/\s|-/g, "")
    .replace(/^\+91/, "")
    .replace(/^91/, "");
const isCustomerPhone = (phone) =>
  INDIAN_CONTACT_REGEX.test(String(phone || "").replace(/\s|-/g, "")) ||
  Boolean(normalizeInternationalPhone(phone));

export const validateInvoicePayload = (
  payload = {},
  { allowLegacyGst = false } = {},
) => {
  const errors = {};
  const customerName = payload?.customerDetails?.name;
  const customerPhone = submittedPhone(payload?.customerDetails);
  const products = payload?.products;
  const gstEnabled = payload?.gst === true;

  if (!customerName || typeof customerName !== "string" || !customerName.trim())
    errors["customerDetails.name"] = "Customer name is required";
  if (
    customerPhone === undefined ||
    customerPhone === null ||
    String(customerPhone).trim() === ""
  ) {
    errors["customerDetails.phone"] = "Customer phone is required";
  } else if (!isCustomerPhone(customerPhone)) {
    errors["customerDetails.phone"] =
      "Customer phone must be a 10-digit Indian mobile number, or a number from another country with + and its country code";
  }

  if (!Array.isArray(products) || products.length === 0) {
    errors.products = "At least one product is required";
  } else {
    products.forEach((product, index) => {
      const path = `products[${index}]`;
      if (
        !product?.productName ||
        typeof product.productName !== "string" ||
        !product.productName.trim()
      )
        errors[`${path}.productName`] = "Product name is required";
      if (
        product?.productQuantity === undefined ||
        product?.productQuantity === null ||
        product.productQuantity === ""
      )
        errors[`${path}.productQuantity`] = "Product quantity is required";
      else if (Number(product.productQuantity) <= 0)
        errors[`${path}.productQuantity`] =
          "Product quantity must be greater than 0";
      if (
        product?.productPrice === undefined ||
        product?.productPrice === null ||
        product.productPrice === ""
      )
        errors[`${path}.productPrice`] = "Product price is required";
      else if (Number(product.productPrice) < 0)
        errors[`${path}.productPrice`] = "Product price must be at least 0";
    });
  }

  if (gstEnabled && !allowLegacyGst) {
    const gstNo = payload?.gstDetails?.gstNo;
    const gstName = payload?.gstDetails?.gstName;
    if (!gstNo || typeof gstNo !== "string" || !gstNo.trim())
      errors["gstDetails.gstNo"] = "GST number is required when gst is true";
    if (!gstName || typeof gstName !== "string" || !gstName.trim())
      errors["gstDetails.gstName"] = "GST name is required when gst is true";
  }

  return { isValid: Object.keys(errors).length === 0, errors };
};

const collectProductQuantities = (products = []) => {
  const quantityByProductId = new Map();

  if (!Array.isArray(products)) return quantityByProductId;

  products.forEach((product) => {
    const productId = product?.productId ? String(product.productId) : "";
    const quantity = Number(product?.productQuantity || 0);

    // Manual invoice rows without productId should not affect CRM stock.
    if (
      !productId ||
      !mongoose.Types.ObjectId.isValid(productId) ||
      quantity <= 0
    )
      return;

    quantityByProductId.set(
      productId,
      (quantityByProductId.get(productId) || 0) + quantity,
    );
  });

  return quantityByProductId;
};

const buildStockChanges = (newProducts = [], oldProducts = []) => {
  const newQuantities = collectProductQuantities(newProducts);
  const oldQuantities = collectProductQuantities(oldProducts);
  const productIds = new Set([
    ...newQuantities.keys(),
    ...oldQuantities.keys(),
  ]);

  return [...productIds]
    .map((productId) => {
      const oldQuantity = oldQuantities.get(productId) || 0;
      const newQuantity = newQuantities.get(productId) || 0;

      // Positive delta returns stock. Negative delta consumes stock.
      return { productId, stockDelta: oldQuantity - newQuantity };
    })
    .filter(({ stockDelta }) => stockDelta !== 0);
};

const assertStockAvailable = async (stockChanges = []) => {
  const consumingChanges = stockChanges.filter(
    ({ stockDelta }) => stockDelta < 0,
  );
  if (!consumingChanges.length) return;

  const stockRecords = await AquaStock.find({
    productId: { $in: consumingChanges.map(({ productId }) => productId) },
  }).select("_id productId productName quantity");

  const stockByProductId = new Map(
    stockRecords.map((stock) => [String(stock.productId), stock]),
  );

  const stockErrors = [];

  consumingChanges.forEach(({ productId, stockDelta }) => {
    const stock = stockByProductId.get(productId);
    const requiredQuantity = Math.abs(stockDelta);

    if (!stock) {
      stockErrors.push({
        productId,
        availableStock: 0,
        requiredQuantity,
        message: "CRM stock record not found",
      });
      return;
    }

    if (Number(stock.quantity || 0) < requiredQuantity) {
      stockErrors.push({
        productId,
        productName: stock.productName,
        availableStock: Number(stock.quantity || 0),
        requiredQuantity,
        message: "Insufficient CRM stock",
      });
    }
  });

  if (stockErrors.length) {
    const error = new Error("Insufficient CRM stock");
    error.statusCode = 400;
    error.errors = stockErrors;
    throw error;
  }
};

// Read-only check that CRM stock covers these invoice lines (throws the same
// "Insufficient CRM stock" error persistInvoice would). Used before an
// offline payment starts, so most shortfalls are refused before payment.
export const assertInvoiceStock = (products = []) =>
  assertStockAvailable(buildStockChanges(products, []));

const applyStockChanges = async (stockChanges = []) => {
  if (!stockChanges.length) return [];

  return Promise.all(
    stockChanges.map(async ({ productId, stockDelta }) => {
      const updatedStock = await AquaStock.findOneAndUpdate(
        { productId },
        { $inc: { quantity: stockDelta }, $set: { lastUpdated: new Date() } },
        { new: true },
      );

      if (!updatedStock && stockDelta < 0) {
        const error = new Error("CRM stock record not found");
        error.statusCode = 400;
        error.errors = [{ productId, message: "CRM stock record not found" }];
        throw error;
      }

      if (updatedStock) {
        updatedStock.totalValue =
          Number(updatedStock.quantity || 0) *
          Number(updatedStock.distributorPrice || 0);
        await updatedStock.save();
      }

      return updatedStock;
    }),
  );
};

const rollbackStockChanges = async (stockChanges = []) => {
  const rollbackChanges = stockChanges.map(({ productId, stockDelta }) => ({
    productId,
    stockDelta: stockDelta * -1,
  }));

  return applyStockChanges(rollbackChanges);
};

const deliverInvoiceWhatsApp = async ({
  invoice,
  pdfUrl,
  dedupeKey,
  trigger = "manual",
}) => {
  return deliverInvoiceWithSmsFallback({
    invoice,
    trigger,
    dedupePrefix: dedupeKey,
    pdfUrl,
  });
};

// Consumes stock, saves the invoice and sends it on WhatsApp. Shared by the
// CRM create endpoint and the AI invoice assistant. The payload must already
// pass validateInvoicePayload. Throws errors carrying statusCode/errors.
// options.autoDeliver=false skips the automatic invoice message (the payment
// link flow sends its own payment-received template instead).
export const persistInvoice = async (payload, { autoDeliver = true } = {}) => {
  const body = {
    ...payload,
    customerDetails: storableCustomerDetails(payload.customerDetails),
  };
  const stockChanges = buildStockChanges(body.products, []);
  await assertStockAvailable(stockChanges);
  await applyStockChanges(stockChanges);

  let invoice;
  try {
    const uniqueId = nanoid(10);
    const now = new Date();
    const formattedDate = now.toISOString().split("T")[0];
    body.invoiceNo = `AQB${uniqueId}|${now.getDate()}${now.getMonth() + 1}${now.getFullYear()}`;
    body.createdAt = formattedDate;
    body.updatedAt = formattedDate;
    body.date = formattedDate;
    body.transport = body.transport || {};
    body.transport.deliveryDate = formattedDate;
    // Only the controlled database migration may create migrated invoices.
    body.migrated = false;
    body.migrationReviewed = false;
    body.migrationReviewedAt = null;

    const savedInvoice = await new AquaInvoice(body).save();
    invoice = savedInvoice.toObject();
  } catch (error) {
    await rollbackStockChanges(stockChanges);
    throw error;
  }

  if (!autoDeliver)
    return {
      invoice,
      whatsappDelivery: { attempted: false, reason: "DEFERRED_TO_CALLER" },
    };

  let whatsappDelivery;
  try {
    const delivery = await deliverInvoiceWhatsApp({
      invoice,
      trigger: "invoice-created",
      dedupeKey: `invoice:${invoice._id}:whatsapp:auto-create`,
    });
    whatsappDelivery = {
      attempted: true,
      sent: delivery?.success === true,
      duplicate: delivery?.duplicate === true,
      provider: "fast2sms",
      channel: delivery?.channel || "whatsapp",
      fallback: delivery?.fallback === true,
    };
  } catch (deliveryError) {
    console.error("Automatic invoice WhatsApp failed", {
      invoiceId: String(invoice._id),
      code: deliveryError?.code,
      message: deliveryError?.message,
    });
    whatsappDelivery = {
      attempted: true,
      sent: false,
      provider: "fast2sms",
      errorCode: deliveryError?.code || "WHATSAPP_DELIVERY_FAILED",
      message:
        deliveryError?.message ||
        "Invoice was created, but WhatsApp delivery failed",
    };
  }

  return { invoice, whatsappDelivery };
};

const createInvoice = async (req, res) => {
  try {
    const { isValid, errors } = validateInvoicePayload(req.body);
    if (!isValid)
      return res
        .status(400)
        .json({ status: false, message: "Validation failed", errors });

    // Transit links and delivery snapshots are only written by Transit.
    const { invoice, whatsappDelivery } = await persistInvoice(
      stripTransitOwnedFields({ ...req.body }),
    );
    res.status(201).json({
      ...invoice,
      ...buildInvoiceViewLinks(invoice._id, invoice),
      whatsappDelivery,
    });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      status: false,
      message: error.statusCode ? error.message : "Server Error",
      errors: error.errors,
      error,
    });
  }
};

const updateInvoice = async (req, res) => {
  let stockChanges = [];
  let stockUpdated = false;

  try {
    const { id } = req.params;
    const invoice = await AquaInvoice.findById(id);
    if (!invoice) return res.status(404).json({ message: "Invoice not found" });

    const isMigratedInvoice = invoice.migrated === true;
    const { isValid, errors } = validateInvoicePayload(req.body, {
      allowLegacyGst: isMigratedInvoice,
    });
    if (!isValid)
      return res
        .status(400)
        .json({ status: false, message: "Validation failed", errors });

    // Historical migrated invoices must never mutate today's stock when staff
    // links them to current products. Their stock movement happened in the past.
    if (!isMigratedInvoice) {
      stockChanges = buildStockChanges(req.body.products, invoice.products);
      await assertStockAvailable(stockChanges);
      await applyStockChanges(stockChanges);
      stockUpdated = true;
    }

    req.body.customerDetails = storableCustomerDetails(
      req.body.customerDetails,
    );
    req.body.invoiceNo = invoice.invoiceNo;
    req.body.createdAt = invoice.createdAt;
    req.body.updatedAt = new Date().toISOString().split("T")[0];
    req.body.date = invoice.date;
    req.body.transport = req.body.transport || {};
    req.body.transport.deliveryDate = invoice.transport?.deliveryDate;

    if (isMigratedInvoice) {
      const products = Array.isArray(req.body.products)
        ? req.body.products
        : [];
      const productsLinked =
        products.length > 0 &&
        products.every((product) =>
          mongoose.Types.ObjectId.isValid(String(product?.productId || "")),
        );
      const customerPhoneReady = isCustomerPhone(
        submittedPhone(req.body?.customerDetails),
      );

      req.body.migrated = true;
      req.body.migrationReviewed = productsLinked && customerPhoneReady;
      req.body.migrationReviewedAt = req.body.migrationReviewed
        ? new Date()
        : null;
    } else {
      delete req.body.migrated;
      delete req.body.migrationReviewed;
      delete req.body.migrationReviewedAt;
    }

    const updatedInvoice = await AquaInvoice.findByIdAndUpdate(id, req.body, {
      new: true,
    });

    if (!updatedInvoice) {
      await rollbackStockChanges(stockChanges);
      return res.status(404).json({ message: "Invoice not found" });
    }

    res.status(200).json(updatedInvoice);
  } catch (error) {
    if (stockUpdated) await rollbackStockChanges(stockChanges);
    console.error(error);
    res.status(error.statusCode || 500).json({
      status: false,
      message: error.statusCode ? error.message : "Server Error",
      errors: error.errors,
      error,
    });
  }
};

const deleteInvoice = async (req, res) => {
  let stockChanges = [];
  let stockUpdated = false;

  try {
    const invoice = await AquaInvoice.findById(req.params.id);
    if (!invoice) return res.status(404).json({ message: "Invoice not found" });

    // Deleting a historical migrated invoice must not return its old
    // quantities into today's CRM stock.
    if (invoice.migrated !== true) {
      stockChanges = buildStockChanges([], invoice.products);
      await applyStockChanges(stockChanges);
      stockUpdated = true;
    }

    const deletedInvoice = await AquaInvoice.findByIdAndDelete(req.params.id);
    if (!deletedInvoice) {
      await rollbackStockChanges(stockChanges);
      return res.status(404).json({ message: "Invoice not found" });
    }

    res
      .status(200)
      .json({ status: true, message: "Invoice deleted successfully" });
  } catch (error) {
    if (stockUpdated) await rollbackStockChanges(stockChanges);
    res.status(500).json({ message: "Server Error", error });
  }
};

const getInvoices = async (req, res) => {
  try {
    const { gst, po, search, user, migrated, migrationReviewed } = req.query;
    const filter = {};
    if (gst === "true") filter.gst = true;
    if (po === "true") filter.po = true;
    if (user === "true") filter.gst = false;
    if (migrated === "true") filter.migrated = true;
    if (migrated === "false") filter.migrated = { $ne: true };
    if (migrationReviewed === "true") filter.migrationReviewed = true;
    if (migrationReviewed === "false") filter.migrationReviewed = { $ne: true };
    if (search) {
      filter.$or = [
        { invoiceNo: { $regex: search, $options: "i" } },
        { "customerDetails.name": { $regex: search, $options: "i" } },
      ];
    }
    const invoices = await AquaInvoice.find(filter)
      .sort({ createdAt: -1 })
      .lean();
    return res
      .status(200)
      .json({ status: true, data: invoices, no: invoices.length });
  } catch (error) {
    return res
      .status(400)
      .json({ status: false, message: "Sorry, please try again" });
  }
};

const getInvoice = async (req, res) => {
  try {
    const { id, name, phone, invoiceNo, gstNo } = req.query;
    const query = {};
    if (id) query._id = id;
    if (name) query["customerDetails.name"] = new RegExp(name, "i");
    if (phone) query["customerDetails.phone"] = phone;
    if (invoiceNo) query.invoiceNo = invoiceNo;
    if (gstNo) query["gstDetails.gstNo"] = gstNo;
    res.status(200).json(await AquaInvoice.findOne(query));
  } catch (error) {
    res.status(500).json({ message: "Server Error", error });
  }
};

const getInvoiceById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id))
      return res.status(400).json({ message: "Invalid invoice id" });
    const invoice = await AquaInvoice.findById(id);
    if (!invoice) return res.status(404).json({ message: "Invoice not found" });
    res.status(200).json(invoice);
  } catch (error) {
    res.status(500).json({ message: "Server Error", error });
  }
};

const getAdminInvoiceView = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid invoice id" });
    }
    const invoice = await AquaInvoice.findById(id).lean();
    if (!invoice) return res.status(404).json({ message: "Invoice not found" });
    return res.status(200).json({
      ...invoice,
      views: buildInvoiceViewLinks(invoice._id, invoice),
    });
  } catch (error) {
    return res.status(500).json({ message: "Server Error" });
  }
};

const getCustomerInvoiceView = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid invoice id" });
    }
    const invoice = await AquaInvoice.findById(id)
      .select("_id invoiceNo customerDetails.name po")
      .lean();
    if (!invoice) return res.status(404).json({ message: "Invoice not found" });
    const views = buildInvoiceViewLinks(invoice._id, invoice);
    return res.status(200).json({
      success: true,
      invoiceId: views.invoiceId,
      invoiceNo: invoice.invoiceNo || "",
      customerName: invoice.customerDetails?.name || "",
      url: views.customerUrl,
      adminUrl: views.adminUrl,
    });
  } catch (error) {
    return res.status(500).json({ message: "Server Error" });
  }
};

const getInvoiceByPhone = async (req, res) => {
  try {
    res
      .status(200)
      .json(
        await AquaInvoice.find({ "customerDetails.phone": req.params.phone }),
      );
  } catch (error) {
    res.status(500).json({ message: "Server Error", error });
  }
};

const getInvoicesByDate = async (req, res) => {
  try {
    const { month, year, startDate, endDate } = req.query;
    const query = {};
    const parseDate = (dateStr) => {
      if (!dateStr) return null;
      const [day, month, year] = dateStr.split("-").map(Number);
      const fullYear = year < 100 ? 2000 + year : year;
      return new Date(fullYear, month - 1, day);
    };
    const parsedStartDate = parseDate(startDate);
    const parsedEndDate = parseDate(endDate);
    if (month) {
      const resolvedYear = year || new Date().getFullYear();
      const monthIndex = new Date(`${month} 1, ${resolvedYear}`).getMonth();
      const s = new Date(resolvedYear, monthIndex, 1);
      const e = new Date(resolvedYear, monthIndex + 1, 0, 23, 59, 59);
      query.createdAt = { $gte: s.toISOString(), $lte: e.toISOString() };
    } else if (year && !month) {
      const s = new Date(year, 1, 1);
      const e = new Date(year, 11, 31, 23, 59, 59);
      query.createdAt = { $gte: s.toISOString(), $lte: e.toISOString() };
    } else if (parsedStartDate && !parsedEndDate) {
      const s = new Date(
        parsedStartDate.getFullYear(),
        parsedStartDate.getMonth(),
        1,
      );
      const e = new Date(
        parsedStartDate.getFullYear(),
        parsedStartDate.getMonth() + 1,
        0,
        23,
        59,
        59,
      );
      query.createdAt = { $gte: s.toISOString(), $lte: e.toISOString() };
    } else if (parsedStartDate && parsedEndDate) {
      query.createdAt = {
        $gte: parsedStartDate.toISOString(),
        $lte: new Date(parsedEndDate.setHours(23, 59, 59)).toISOString(),
      };
    } else {
      const today = new Date();
      const s = new Date(today.setHours(0, 0, 0, 0));
      const e = new Date(today.setHours(23, 59, 59));
      query.createdAt = { $gte: s.toISOString(), $lte: e.toISOString() };
    }
    const invoices = await AquaInvoice.find(query);
    res
      .status(200)
      .json({ success: true, data: invoices, no: invoices.length });
  } catch (error) {
    res.status(500).json({ message: "Server Error", error });
  }
};

const notifySpecificInvoiceMember = async (req, res) => {
  try {
    const invoice = await AquaInvoice.findById(req.params.id).lean();
    if (!invoice)
      return res
        .status(404)
        .json({ success: false, message: "Invoice not found" });

    const delivery = await deliverInvoiceWhatsApp({
      invoice,
      pdfUrl: req.body?.pdfUrl,
      trigger: "crm-manual",
    });

    return res.status(200).json({
      success: true,
      message:
        delivery.channel === "sms"
          ? "WhatsApp failed; invoice sent by SMS"
          : "Invoice sent on WhatsApp",
      delivery,
    });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      success: false,
      message: error?.message || "Failed to send invoice on WhatsApp",
      errorCode: error?.code || "WHATSAPP_DELIVERY_FAILED",
      missingConfiguration: error?.details?.missing || [],
    });
  }
};

const NotifyInvoiceMembers = async (req, res) => {
  try {
    const invoices = await AquaInvoice.find(
      buildInvoiceAutomationEligibilityFilter(),
    ).lean();
    const data = req.body;
    const year = new Date().getFullYear();
    if (data.send !== "all" || !data.festival || !data.messageId)
      return res.status(400).json({
        error:
          "Festival name, approved Fast2SMS messageId, and send=all are required.",
      });
    const results = [];
    for (const invoice of invoices) {
      const { name: customerName, phone } = invoice.customerDetails || {};
      if (!phone) continue;
      const customerUrl = buildInvoiceViewLinks(
        invoice._id,
        invoice,
      ).customerUrl;
      const message = `Fast2SMS campaign template ${data.messageId}`;
      try {
        const delivery = await sendFast2SmsWhatsAppTemplate({
          to: phone,
          messageId: data.messageId,
          variables: [
            customerName || "Customer",
            data.festival,
            String(year),
            invoice.invoiceNo || "",
            customerUrl,
          ],
          udf: [String(invoice._id), "festival", data.festival],
        });
        await NotificationLog.create({
          invoiceId: invoice._id,
          phone: normalizeIndianPhone(phone),
          message,
          status: "sent",
          response: delivery,
        });
        results.push({ invoiceId: invoice._id, status: "sent" });
      } catch (err) {
        await NotificationLog.create({
          invoiceId: invoice._id,
          phone: normalizeIndianPhone(phone),
          message,
          status: "failed",
          response: err?.error || err?.message || err,
        });
        results.push({ invoiceId: invoice._id, status: "failed" });
      }
    }
    return res.json({
      success: true,
      message: "Notifications processed",
      resultsCount: results.length,
      results,
    });
  } catch (error) {
    return res.status(500).json({ error: "Internal server error." });
  }
};

export default {
  createInvoice,
  getAdminInvoiceView,
  getCustomerInvoiceView,
  updateInvoice,
  getInvoice,
  getInvoices,
  deleteInvoice,
  getInvoiceById,
  getInvoiceByPhone,
  getInvoicesByDate,
  NotifyInvoiceMembers,
  notifySpecificInvoiceMember,
};
