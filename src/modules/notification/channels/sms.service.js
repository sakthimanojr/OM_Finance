const env = require('../../../config/env');
const logger = require('../../../utils/logger');

/**
 * Normalizes Indian phone numbers (e.g. "+91 81225 04829", "91 90806 59626", "8015810364")
 * into provider-ready formats.
 */
function normalizeIndianPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return null;

  const last10 = digits.length === 12 && digits.startsWith('91')
    ? digits.slice(2)
    : digits.length === 11 && digits.startsWith('0')
      ? digits.slice(1)
      : digits;

  if (last10.length < 10) return null;
  const tenDigits = last10.slice(-10);

  return {
    tenDigits,
    withCountryCode: `91${tenDigits}`,
    e164: `+91${tenDigits}`,
  };
}

/**
 * Dispatches an SMS through the configured provider:
 * - 'none' (default): safe dev stub (logs message without external HTTP call)
 * - 'textbee': TextBee Android SMS Gateway (free tier, sends via your SIM)
 * - 'fast2sms': Fast2SMS bulkV2 (Quick 'q' or DLT 'dlt' route)
 * - 'msg91': MSG91 Flow v5 (with DLT template) or v2 fallback
 * - 'twilio': Twilio Programmable Messaging API
 */
async function send(phone, message, options = {}) {
  const provider = (env.SMS_PROVIDER || 'none').trim().toLowerCase();

  if (!provider || provider === 'none') {
    logger.info(`[SMS STUB] To: ${phone} | Message: ${message}`);
    return { status: 'STUBBED' };
  }

  const normalized = normalizeIndianPhone(phone);
  if (!normalized) {
    logger.warn(`SMS skipped: invalid phone number "${phone}"`);
    return { status: 'FAILED', error: 'Invalid phone number' };
  }

  if (!env.SMS_API_KEY) {
    logger.error(`SMS send failed: SMS_API_KEY missing for provider "${provider}"`);
    return { status: 'FAILED', error: 'SMS_API_KEY not configured' };
  }

  try {
    if (provider === 'textbee') {
      const deviceId = options.deviceId || env.SMS_DEVICE_ID;
      const res = await fetch('https://api.textbee.dev/api/v1/gateway/send-sms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': env.SMS_API_KEY,
        },
        body: JSON.stringify({
          recipients: [normalized.e164],
          message,
          ...(deviceId ? { deviceId } : {}),
        }),
      });
      if (!res.ok) throw new Error(`TextBee responded with ${res.status}`);
      return { status: 'SENT' };
    }

    if (provider === 'fast2sms') {
      const templateId = options.dltTemplateId || env.SMS_DLT_TEMPLATE_ID;
      const route = env.SMS_FAST2SMS_ROUTE || (templateId ? 'dlt' : 'q');
      const payload = route === 'dlt' && templateId
        ? {
            route: 'dlt',
            sender_id: env.SMS_SENDER_ID,
            message: templateId,
            variables_values: options.variablesValues || message,
            flash: 0,
            numbers: normalized.tenDigits,
          }
        : {
            route,
            message,
            language: 'unicode',
            flash: 0,
            numbers: normalized.tenDigits,
          };

      const res = await fetch('https://www.fast2sms.com/dev/bulkV2', {
        method: 'POST',
        headers: {
          authorization: env.SMS_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Fast2SMS responded with ${res.status}`);
      return { status: 'SENT' };
    }

    if (provider === 'msg91') {
      const templateId = options.dltTemplateId || env.SMS_DLT_TEMPLATE_ID;
      if (templateId) {
        const res = await fetch('https://control.msg91.com/api/v5/flow/', {
          method: 'POST',
          headers: {
            authkey: env.SMS_API_KEY,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            template_id: templateId,
            sender: env.SMS_SENDER_ID,
            short_url: '0',
            mobiles: normalized.withCountryCode,
            ...(options.variables || { message }),
          }),
        });
        if (!res.ok) throw new Error(`MSG91 responded with ${res.status}`);
        return { status: 'SENT' };
      }

      const res = await fetch('https://api.msg91.com/api/v2/sendsms', {
        method: 'POST',
        headers: {
          authkey: env.SMS_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sender: env.SMS_SENDER_ID,
          route: '4',
          country: '91',
          unicode: 1,
          sms: [{ message, to: [normalized.tenDigits] }],
        }),
      });
      if (!res.ok) throw new Error(`MSG91 v2 responded with ${res.status}`);
      return { status: 'SENT' };
    }

    if (provider === 'twilio') {
      const accountSid = env.TWILIO_ACCOUNT_SID;
      if (!accountSid) throw new Error('TWILIO_ACCOUNT_SID is not configured');
      const auth = Buffer.from(`${accountSid}:${env.SMS_API_KEY}`).toString('base64');
      const form = new URLSearchParams({
        To: normalized.e164,
        From: env.SMS_SENDER_ID || '',
        Body: message,
      });
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
      if (!res.ok) throw new Error(`Twilio responded with ${res.status}`);
      return { status: 'SENT' };
    }

    const res = await fetch(`https://api.${provider}.com/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SMS_API_KEY}`,
      },
      body: JSON.stringify({ to: normalized.e164, from: env.SMS_SENDER_ID, message }),
    });
    if (!res.ok) throw new Error(`SMS provider responded with ${res.status}`);
    return { status: 'SENT' };
  } catch (err) {
    logger.error(`SMS send failed: ${err.message}`);
    return { status: 'FAILED', error: err.message };
  }
}

module.exports = { send, normalizeIndianPhone };
