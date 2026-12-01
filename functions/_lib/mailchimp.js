/**
 * Add or update one contact in the Mailchimp audience, with tags.
 *
 * Only for people who said yes to emails (the opt-in box on the booking forms,
 * or Tim recording a yes in store). Someone already in the audience keeps their
 * current status, so a past unsubscribe is never undone.
 *
 * Env: MAILCHIMP_API_KEY (secret), MAILCHIMP_LIST_ID (default 8352715181), MAILCHIMP_DC (default us1).
 */
export async function mailchimpUpsert(env, { email, firstName = '', lastName = '', tags = [] }) {
  const key = env.MAILCHIMP_API_KEY;
  email = String(email || '').trim().toLowerCase();
  if (!key || !email) return false;
  const list = env.MAILCHIMP_LIST_ID || '8352715181';
  const dc = env.MAILCHIMP_DC || 'us1';
  const hash = await md5(email);
  const base = `https://${dc}.api.mailchimp.com/3.0/lists/${list}/members/${hash}`;
  const headers = { Authorization: `Basic ${btoa(`anystring:${key}`)}`, 'Content-Type': 'application/json' };

  const put = await fetch(base, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ email_address: email, status_if_new: 'subscribed', merge_fields: { FNAME: firstName, LNAME: lastName } }),
  });
  if (!put.ok) {
    console.error('Mailchimp upsert failed:', put.status, await put.text());
    return false;
  }
  const clean = [...new Set(tags.filter(Boolean))];
  if (clean.length) {
    const t = await fetch(`${base}/tags`, { method: 'POST', headers, body: JSON.stringify({ tags: clean.map((name) => ({ name, status: 'active' })) }) });
    if (!t.ok) console.error('Mailchimp tags failed:', t.status, await t.text());
  }
  return true;
}

/** Tags for a customer: where they came from, what for, and their wedding month. */
export function customerTags(c) {
  const tags = ['Booked appointment'];
  if (c.type) tags.push(`${c.type} appointment`);
  const m = /^(\d{4})-(\d{2})/.exec(c.wedding_date || '');
  if (m) tags.push(`Wedding ${m[1]}-${m[2]}`);
  return tags;
}

async function md5(text) {
  const buf = await crypto.subtle.digest('MD5', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
