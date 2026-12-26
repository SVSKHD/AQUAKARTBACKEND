# Fast2SMS WhatsApp integration

The backend sends approved WhatsApp templates through Fast2SMS. The API key is
kept on the server and must not be sent to the CRM or browser.

## Configuration

- `FAST2SMS_API_KEY`: API Authorization key from Fast2SMS.
- `FAST2SMS_WHATSAPP_PHONE_NUMBER_ID`: connected WABA phone-number ID.
- `FAST2SMS_WHATSAPP_INVOICE_MESSAGE_ID`: approved invoice template message ID.
- `FAST2SMS_BASE_URL`: optional; defaults to `https://www.fast2sms.com`.
- `FAST2SMS_WHATSAPP_API_VERSION`: optional; version in the Meta-format URL used
  for numbers outside India. Defaults to `v26.0`.

The backend also accepts these migration aliases, but new Jenkins deployments
should use the canonical names above:

- `FAST2SMS_AUTHORIZATION_KEY` for `FAST2SMS_API_KEY`
- `FAST2SMS_PHONE_NUMBER_ID` for `FAST2SMS_WHATSAPP_PHONE_NUMBER_ID`
- `FAST2SMS_WHATSAPP_MESSAGE_ID` for `FAST2SMS_WHATSAPP_INVOICE_MESSAGE_ID`

If configuration is incomplete, CRM invoice delivery returns the exact missing
variable names. SMS fallback is attempted only when the SMS provider is fully
configured, so a disabled SMS fallback cannot hide the original WhatsApp error.

The invoice template variables are sent in this order:

1. customer name
2. invoice number
3. secure customer invoice URL

If the CRM supplies a public HTTPS `pdfUrl`, it is passed as the template header
media and receives an `AquaKart-Invoice-<number>.pdf` document filename. The
Fast2SMS template therefore needs a PDF document header when attachments are
required.

## Numbers outside India

- **Input**: `customerDetails.phone` on `POST /v1/crm/create/invoice` and
  `PUT /v1/crm/update/invoice/:id` accepts a ten-digit Indian number, or
  `+<country code><number>` with an optional ISO `phoneCountry` (`US`, `GB`).
- **Storage**: a foreign number goes to `customerDetails.phoneInternational`
  and `phoneCountry`; `customerDetails.phone` stays empty. Some foreign numbers
  (Singapore `+65 8123 4567`) also have ten digits starting with 6-9, so in
  `phone` the Indian-only code would take them for someone else's number. Use
  `customerWhatsAppPhone()` from `src/utils/customerPhone.js` to read either.
- **Sending**: the simple endpoint (`GET /dev/whatsapp`) is documented for
  Indian numbers only and is still used for them. A `+` number goes to the
  Meta-format endpoint (`POST /dev/whatsapp/{version}/{phone_number_id}/messages`,
  `fast2SmsInternational.js`). It needs the template's name, language and
  components, which are read from the template list by message ID and cached for
  10 minutes. A reply without a message ID counts as a failure.
- **Account**: Fast2SMS publishes rates for Indian numbers only and says to ask
  its sales team about other countries. Confirm that sending abroad is enabled
  and what it costs before relying on it.
- **Still Indian only**: SMS fallback, daily invoice reminders, service
  reminders, festival campaigns, payment receipts, quotations, pre-invoices, OTP
  and the public phone lookup. They skip foreign numbers.

## CRM endpoints

- `GET /v1/notify/status` checks configuration without exposing secrets.
- `GET /v1/notify/whatsapp/templates` retrieves WABA/template details for an admin.
- `POST /v1/crm/notify/invoice/:id` sends the configured invoice template.
- `POST /v1/notify/send-whatsapp` sends another approved template by `messageId`.

If WhatsApp delivery fails, invoice delivery falls back to the configured
Fast2SMS DLT SMS template. Configure `FAST2SMS_SMS_ENABLED=true`,
`FAST2SMS_SMS_SENDER_ID`, and `FAST2SMS_SMS_INVOICE_MESSAGE_ID` after the DLT
template is approved. Variables use the same order as the WhatsApp template.

At 08:00 Asia/Kolkata, the backend retries invoices that are not yet linked to a
verified customer (`firebaseUid` is empty). A per-invoice, per-day dedupe key
prevents duplicate sends after restarts. Set `INVOICE_REMINDER_ENABLED=false`
to pause the job.

## Payment-success templates

Admin order alerts (default 9014774667), storefront order confirmations and
payment-link receipts with the invoice link use their own templates; see
[PAYMENT_NOTIFICATIONS.md](PAYMENT_NOTIFICATIONS.md). Every template variable
has `|` replaced with `/` before sending, because Fast2SMS uses `|` as the
variable separator and invoice numbers contain it.
