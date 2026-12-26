import axios from "axios";

// WhatsApp templates to numbers outside India.
//
// Fast2SMS's simple endpoint (/dev/whatsapp) takes 10-digit Indian numbers
// only. Its Meta-format endpoint takes a full number with country code, but
// wants the template's name, language and components instead of a message ID,
// so those are read from the template list and cached.
// Docs: https://docs.fast2sms.com/reference/sendtemplatewithvariable

const TEMPLATE_TTL_MS = 10 * 60 * 1000;
const templateCache = new Map();

export const clearTemplateCache = () => templateCache.clear();

const fail = (message, code, statusCode = 502, details) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  error.details = details;
  return error;
};

const findTemplate = async (config, messageId, listTemplates) => {
  const key = `${config.phoneNumberId}:${messageId}`;
  const cached = templateCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.template;

  let list;
  try {
    list = await listTemplates();
  } catch (error) {
    throw fail(
      `Could not read the WhatsApp template from Fast2SMS: ${error.response?.data?.message || error.message}`,
      "FAST2SMS_REQUEST_FAILED",
      error.statusCode || 502,
      error.response?.data,
    );
  }
  const template = (Array.isArray(list?.data) ? list.data : [])
    .flatMap((account) => account?.templates || [])
    .find((item) => String(item?.message_id) === String(messageId));
  if (!template)
    throw fail(
      `WhatsApp template ${messageId} was not found in the Fast2SMS account`,
      "FAST2SMS_TEMPLATE_NOT_FOUND",
    );
  templateCache.set(key, { template, expires: Date.now() + TEMPLATE_TTL_MS });
  return template;
};

// "Hi {{1}}, invoice {{2}}" -> ["1", "2"], each once, in order.
const placeholders = (text = "") => [
  ...new Set(
    [...String(text).matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((match) => match[1]),
  ),
];

// Meta rejects line breaks, tabs and long runs of spaces in a parameter.
const clean = (value) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Fills a template's components. Variables are used in the same order as on
 * the simple endpoint: header, body, then buttons.
 */
export const buildTemplateComponents = ({
  template,
  variables = [],
  mediaUrl,
  documentFilename,
}) => {
  const values = variables.map(clean);
  const parts = Array.isArray(template?.components) ? template.components : [];
  const ofType = (type) =>
    parts.find((part) => String(part?.type).toUpperCase() === type);
  const take = (names, named = true) =>
    names.map((name) => {
      if (!values.length)
        throw fail(
          "The WhatsApp template needs more values than were sent",
          "WHATSAPP_TEMPLATE_MISMATCH",
          400,
        );
      return {
        type: "text",
        ...(named && !/^\d+$/.test(name) ? { parameter_name: name } : {}),
        text: values.shift(),
      };
    });

  const components = [];
  const header = ofType("HEADER");
  const format = String(header?.format || "TEXT").toLowerCase();
  if (header && format === "text") {
    const parameters = take(placeholders(header.text));
    if (parameters.length) components.push({ type: "header", parameters });
  } else if (["document", "image", "video"].includes(format)) {
    if (!mediaUrl)
      throw fail(
        `The WhatsApp template needs a ${format} link in its header`,
        "WHATSAPP_TEMPLATE_MEDIA_REQUIRED",
        400,
      );
    const media = { link: mediaUrl };
    if (format === "document" && documentFilename)
      media.filename = documentFilename;
    components.push({
      type: "header",
      parameters: [{ type: format, [format]: media }],
    });
  }

  const body = take(placeholders(ofType("BODY")?.text));
  if (body.length) components.push({ type: "body", parameters: body });

  (ofType("BUTTONS")?.buttons || []).forEach((button, index) => {
    const parameters = take(placeholders(button?.url), false);
    if (parameters.length)
      components.push({
        type: "button",
        sub_type: "url",
        index: String(index),
        parameters,
      });
  });
  return components;
};

const providerMessage = (data) =>
  data?.error?.message ||
  (typeof data?.error === "string" ? data.error : "") ||
  (Array.isArray(data?.message) ? data.message.join(" ") : data?.message);

export const sendInternationalTemplate = async ({
  config,
  to,
  messageId,
  variables,
  mediaUrl,
  documentFilename,
  listTemplates,
}) => {
  const template = await findTemplate(config, messageId, listTemplates);
  const components = buildTemplateComponents({
    template,
    variables,
    mediaUrl,
    documentFilename,
  });

  let data;
  try {
    const response = await axios.post(
      `${config.baseUrl}/dev/whatsapp/${config.apiVersion}/${config.phoneNumberId}/messages`,
      {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "template",
        template: {
          name: template.template_name,
          language: { code: template.language },
          ...(components.length ? { components } : {}),
        },
      },
      { headers: { Authorization: config.apiKey }, timeout: 15000 },
    );
    data = response.data;
  } catch (error) {
    throw fail(
      `WhatsApp to a number outside India failed: ${providerMessage(error.response?.data) || error.message}`,
      "FAST2SMS_REQUEST_FAILED",
      error.response?.status || 502,
      error.response?.data,
    );
  }
  // Only a message ID proves the message was accepted.
  if (!data?.messages?.[0]?.id)
    throw fail(
      `WhatsApp to a number outside India was not accepted: ${providerMessage(data) || "Fast2SMS returned no message ID"}`,
      "FAST2SMS_REJECTED",
      502,
      data,
    );
  return { success: true, provider: "fast2sms", international: true, data };
};
