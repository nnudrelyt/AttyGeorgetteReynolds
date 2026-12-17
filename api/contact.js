// POST /api/contact: delivers the website form to Georgette via Resend.
// Vercel serverless function, no dependencies.
//
// Env vars (Vercel → Project → Settings → Environment Variables):
//   RESEND_API_KEY      Resend API key
//   CONTACT_TO_EMAIL    hello@georgettereynoldslaw.com
//   CONTACT_FROM_EMAIL  verified sender, e.g. "Georgette Reynolds Website <website@send.georgettereynoldslaw.com>"
//   RECAPTCHA_SECRET_KEY  reCAPTCHA v3 secret. When set, every submit needs a passing token
//   RECAPTCHA_MIN_SCORE   optional; 0-1, default 0.5. Lower lets more through, higher blocks more

const LIMITS = { firstName: 80, lastName: 80, phone: 40, email: 200, message: 5000 };

const escapeHtml = (s) =>
  s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

// Single-line fields lose line breaks so they can't reach the subject or reply-to header.
const clean = (value, key) => {
  const s = typeof value === 'string' ? value.trim().slice(0, LIMITS[key]) : '';
  return key === 'message' ? s : s.replace(/[\r\n]+/g, ' ');
};

// reCAPTCHA v3 check. Returns true to allow. Off (true) when no secret is set.
// If Google itself can't be reached the message is allowed rather than losing a real inquiry.
async function passesCaptcha(token, ip) {
  const secret = process.env.RECAPTCHA_SECRET_KEY;
  if (!secret) return true;
  if (typeof token !== 'string' || !token) { console.warn('captcha: missing token'); return false; }
  try {
    const params = new URLSearchParams({ secret, response: token });
    if (ip) params.set('remoteip', ip);
    const r = await fetch('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST', body: params, signal: AbortSignal.timeout(5000)
    });
    if (!r.ok) { console.error('captcha: siteverify', r.status); return true; }
    const v = await r.json();
    const min = Number(process.env.RECAPTCHA_MIN_SCORE || 0.5);
    const ok = v.success === true && v.action === 'contact' && v.score >= min;
    if (!ok) console.warn('captcha: rejected', JSON.stringify({ success: v.success, score: v.score, action: v.action, errors: v['error-codes'] }));
    return ok;
  } catch (err) {
    console.error('captcha: unexpected', err);
    return true;
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  } catch (err) {
    body = null;
  }
  if (!body || typeof body !== 'object') return res.status(400).json({ error: 'Invalid request.' });

  const f = {};
  for (const key of Object.keys(LIMITS)) f[key] = clean(body[key], key);

  if (!f.firstName) return res.status(400).json({ error: 'First name is required.' });
  if (!f.phone && !f.email) return res.status(400).json({ error: 'A phone number or email is required.' });
  if (f.email && !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(f.email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  if (body.acknowledged !== 'yes') return res.status(400).json({ error: 'Please accept the disclaimer.' });

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (!(await passesCaptcha(body.captcha, ip))) return res.status(403).json({ error: 'Spam check failed.' });

  const { RESEND_API_KEY, CONTACT_TO_EMAIL, CONTACT_FROM_EMAIL } = process.env;
  if (!RESEND_API_KEY || !CONTACT_TO_EMAIL || !CONTACT_FROM_EMAIL) {
    console.error('contact: missing RESEND_API_KEY, CONTACT_TO_EMAIL or CONTACT_FROM_EMAIL');
    return res.status(500).json({ error: 'Email is not configured yet.' });
  }

  const name = [f.firstName, f.lastName].filter(Boolean).join(' ');
  const rows = [
    ['Name', name],
    ['Phone', f.phone || 'Not given'],
    ['Email', f.email || 'Not given'],
    ['Message', f.message || 'No message']
  ];
  const payload = {
    from: CONTACT_FROM_EMAIL,
    to: [CONTACT_TO_EMAIL],
    subject: `New website inquiry from ${name}`,
    text: rows.map(([k, v]) => `${k}: ${v}`).join('\n\n'),
    html: rows
      .map(([k, v]) => `<p style="font-family:sans-serif"><strong>${k}:</strong> ${escapeHtml(v).replace(/\n/g, '<br>')}</p>`)
      .join('')
  };
  if (f.email) payload.reply_to = f.email;

  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!r.ok) {
      console.error('contact: Resend error', r.status, await r.text().catch(() => ''));
      return res.status(502).json({ error: 'Could not send.' });
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('contact: request failed', err);
    return res.status(502).json({ error: 'Could not send.' });
  }
};
