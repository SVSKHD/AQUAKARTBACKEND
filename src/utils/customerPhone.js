import { normalizeIndianPhone } from "./invoiceAccess.js";

// Customer phones outside India.
//
// `customerDetails.phone` holds Indian numbers only (10 digits). A foreign
// number is kept in `customerDetails.phoneInternational` as "+<country
// code><number>", and `phone` stays empty. That is deliberate: some foreign
// numbers (Singapore +65 8123 4567) also have ten digits starting with 6-9, so
// in `phone` the Indian-only code (public lookup, OTP, SMS, reminders) would
// take them for another person's Indian number.

const E164 = /^\+[1-9]\d{7,14}$/;

/** "+1 (415) 555-2671" -> "+14155552671"; "" for Indian or invalid numbers. */
export const normalizeInternationalPhone = (value = "") => {
  const text = String(value ?? "").trim();
  if (!/^(\+|00)/.test(text) || !/^[+\d\s().-]+$/.test(text)) return "";
  const phone = `+${text.replace(/\D/g, "").replace(/^00/, "")}`;
  return E164.test(phone) && !phone.startsWith("+91") ? phone : "";
};

const normalizeCountry = (value) => {
  const country = String(value ?? "")
    .trim()
    .toUpperCase();
  return /^[A-Z]{2}$/.test(country) && country !== "IN" ? country : undefined;
};

/**
 * Customer details as they are stored. A foreign number sent as `phone` (or
 * echoed back as `phoneInternational`) moves to `phoneInternational`; for an
 * Indian number both international fields are removed. Returns a new object.
 */
export const storableCustomerDetails = (details) => {
  if (!details || typeof details !== "object") return details;
  const { phoneInternational, phoneCountry, ...rest } = details;
  const international = normalizeInternationalPhone(
    rest.phone || phoneInternational,
  );
  if (!international) return rest;
  delete rest.phone;
  const country = normalizeCountry(phoneCountry);
  return {
    ...rest,
    phoneInternational: international,
    ...(country ? { phoneCountry: country } : {}),
  };
};

/** The phone a client sent, whichever field it is in. */
export const submittedPhone = (details = {}) =>
  details?.phone || details?.phoneInternational || "";

/** "9876543210" -> "98••••••10": a reminder of which number is on the invoice. */
export const maskPhone = (value = "") => {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length < 8) return "";
  return `${digits.slice(0, 2)}${"•".repeat(digits.length - 4)}${digits.slice(-2)}`;
};

/** Whether a typed number is the phone from customerWhatsAppPhone(). */
export const isSamePhone = (typed, phone) => {
  if (typeof typed !== "string" || !phone) return false;
  return phone.startsWith("+")
    ? typed.replace(/\D/g, "").replace(/^00/, "") === phone.slice(1)
    : normalizeIndianPhone(typed) === phone;
};

/** WhatsApp recipient: 10 Indian digits, "+<foreign number>", or "". */
export const customerWhatsAppPhone = (details = {}) =>
  normalizeInternationalPhone(details?.phoneInternational) ||
  normalizeIndianPhone(details?.phone);
