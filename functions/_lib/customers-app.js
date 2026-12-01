/**
 * /customers: Tim's private customer list.
 *
 * Everything under /customers goes through here (called from functions/_middleware.js):
 *   - a passcode sign-in (env CUSTOMERS_PASSCODE, secret), remembered by a signed
 *     cookie for 180 days so Tim signs in once per computer
 *   - the data API at /customers/api/*
 *   - the page itself (customers.html), only after sign-in
 * Nothing here is indexed or cached.
 *
 * Kept out of /api/ on purpose: the site's WAF rule allows 3 requests a minute on /api/*.
 */

import { ensureSchema, STATUSES, calgaryToday, followUpFor } from './customers-db.js';
import { mailchimpUpsert, customerTags } from './mailchimp.js';

const COOKIE = 'tj_customers';
const MAX_AGE = 60 * 60 * 24 * 180;
const NO_INDEX = { 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

export async function handleCustomers(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (!env.CUSTOMERS_DB || !env.CUSTOMERS_PASSCODE) {
    return html(page('Not set up yet', '<p>The customer list needs its database and passcode connected in Cloudflare.</p>'), 503);
  }
  const db = env.CUSTOMERS_DB;
  await ensureSchema(db);

  if (path === '/customers/login' && request.method === 'POST') return login(request, env, db);
  if (path === '/customers/logout') {
    return new Response(null, { status: 302, headers: { ...NO_INDEX, Location: '/customers', 'Set-Cookie': `${COOKIE}=; Path=/customers; Max-Age=0; HttpOnly; Secure; SameSite=Strict` } });
  }

  const signedIn = await checkCookie(request, env);
  if (path.startsWith('/customers/api/')) {
    if (!signedIn) return json({ ok: false, error: 'Signed out' }, 401);
    return api(request, db, path.slice('/customers/api'.length), url, context);
  }
  if (!signedIn) return html(loginPage(url.searchParams.get('e')));

  // Signed in: serve the page (customers.html) with no-index headers.
  const res = await env.ASSETS.fetch(new Request(new URL('/customers', url.origin), { headers: request.headers }));
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(NO_INDEX)) out.headers.set(k, v);
  return out;
}

/* ── Sign-in ─────────────────────────────────────────────────────────────── */

async function login(request, env, db) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const recent = await db.prepare(`SELECT count(*) AS n FROM login_attempts WHERE ip = ? AND at > datetime('now', '-15 minutes')`).bind(ip).first();
  if (recent && recent.n >= 8) return redirect('/customers?e=wait');

  const form = await request.formData();
  const given = String(form.get('passcode') || '').trim();
  if (!(await sameText(given, String(env.CUSTOMERS_PASSCODE)))) {
    await db.prepare(`INSERT INTO login_attempts (ip) VALUES (?)`).bind(ip).run();
    await db.prepare(`DELETE FROM login_attempts WHERE at < datetime('now', '-1 day')`).run();
    return redirect('/customers?e=wrong');
  }
  const expires = Math.floor(Date.now() / 1000) + MAX_AGE;
  const token = `${expires}.${await sign(String(expires), secretOf(env))}`;
  return new Response(null, {
    status: 302,
    headers: { ...NO_INDEX, Location: '/customers', 'Set-Cookie': `${COOKIE}=${token}; Path=/customers; Max-Age=${MAX_AGE}; HttpOnly; Secure; SameSite=Strict` },
  });
}

async function checkCookie(request, env) {
  const raw = (request.headers.get('Cookie') || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  if (!raw) return false;
  const [expires, sig] = raw.slice(COOKIE.length + 1).split('.');
  if (!expires || !sig || Number(expires) < Date.now() / 1000) return false;
  return sameText(sig, await sign(expires, secretOf(env)));
}

function secretOf(env) {
  return env.CUSTOMERS_SECRET || `tj-customers:${env.CUSTOMERS_PASSCODE}`;
}

async function sign(text, secret) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(mac))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Constant-time comparison via hashing both sides. */
async function sameText(a, b) {
  const h = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [x, y] = [await h(a), await h(b)];
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/* ── Data API ────────────────────────────────────────────────────────────── */

const EDITABLE = ['name', 'contact', 'email', 'phone', 'type', 'service', 'custom', 'status', 'appointment_at', 'appointment_note', 'wedding_date', 'party_size', 'notes', 'follow_up_on', 'optin'];
const STAGE_WORDS = { new: 'Needs a reply', waiting: 'Waiting on them', booked: 'Booked', came_in: 'Came in', quote: 'Quote given', fitted: 'Fittings done', ordered: 'Ordered', paid: 'Paid', picked_up: 'Picked up', cancelled: 'Cancelled', missed: 'No-show', removed: 'Removed' };

async function api(request, db, path, url, context) {
  try {
    // GET /customers/api/customers
    if (path === '/customers' && request.method === 'GET') {
      const { results } = await db.prepare(`SELECT * FROM customers WHERE status != 'removed' ORDER BY requested DESC, id DESC`).all();
      const members = (await db.prepare(`SELECT * FROM party_members ORDER BY customer_id, CASE role WHEN 'Groom' THEN 0 WHEN 'Best man' THEN 1 ELSE 2 END, id`).all()).results;
      return json({ ok: true, today: calgaryToday(), customers: results, members });
    }
    // POST /customers/api/customers  (add a walk-in or phone booking)
    if (path === '/customers' && request.method === 'POST') {
      const body = await request.json();
      const c = clean(body);
      if (!c.name) return json({ ok: false, error: 'A name is needed.' }, 400);
      const status = c.status || (c.appointment_at ? 'booked' : 'came_in');
      const res = await db.prepare(
        `INSERT INTO customers (name, email, phone, type, service, custom, requested, status, appointment_at, appointment_note, wedding_date, party_size, notes, follow_up_on, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'added')`
      ).bind(c.name, c.email || '', c.phone || '', c.type || '', c.service || '', c.custom ? 1 : 0, calgaryToday(), status,
        c.appointment_at || '', c.appointment_note || '', c.wedding_date || '', c.party_size || 0, c.notes || '', followUpFor(status)).run();
      const id = res.meta.last_row_id;
      await logActivity(db, id, `Added by hand (${STAGE_WORDS[status]})`);
      return json({ ok: true, id });
    }
    // POST /customers/api/import  (one-time load of past bookings; refuses to run twice)
    if (path === '/import' && request.method === 'POST') {
      const done = await db.prepare(`SELECT count(*) AS n FROM customers WHERE source = 'import'`).first();
      if (done && done.n) return json({ ok: false, error: `Already imported (${done.n} people).` }, 409);
      const { people } = await request.json();
      if (!Array.isArray(people) || !people.length) return json({ ok: false, error: 'Nothing to import.' }, 400);
      const stmts = [];
      for (const raw of people) {
        const c = clean({ ...raw, status: raw.status === 'unanswered' ? 'new' : raw.status });
        if (!c.name) continue;
        const appt = String(raw.appointment || '').trim();
        const iso = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(appt) ? appt.replace(' ', 'T') : '';
        stmts.push(db.prepare(
          `INSERT INTO customers (name, contact, email, phone, type, service, custom, requested, status, appointment_at, appointment_note, wedding_date, party_size, notes, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import')`
        ).bind(c.name, c.contact || '', c.email || '', c.phone || '', c.type || '', c.service || '', c.custom ? 1 : 0,
          String(raw.requested || ''), c.status || 'booked', iso, iso ? '' : appt, String(raw.wedding_date || ''), c.party_size || 0, c.notes || ''));
      }
      await db.batch(stmts);
      await db.prepare(`INSERT INTO activity (customer_id, what) SELECT id, 'Imported from the appointments inbox' FROM customers WHERE source = 'import'`).run();
      return json({ ok: true, imported: stmts.length });
    }
    // Wedding party sheet
    // POST /customers/api/customers/:id/members  add a person to the party
    const pm = /^\/customers\/(\d+)\/members$/.exec(path);
    if (pm && request.method === 'POST') {
      const id = Number(pm[1]);
      const owner = await db.prepare(`SELECT id, name FROM customers WHERE id = ?`).bind(id).first();
      if (!owner) return json({ ok: false, error: 'Not found.' }, 404);
      const m = cleanMember(await request.json());
      const res = await db.prepare(`INSERT INTO party_members (customer_id, name, role, phone, jacket, pant, shirt, colour, custom) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, m.name || '', m.role || 'Groomsman', m.phone || '', m.jacket || '', m.pant || '', m.shirt || '', m.colour || '', m.custom || 0).run();
      await logActivity(db, id, `Party sheet: added ${m.name || 'a ' + (m.role || 'groomsman').toLowerCase()}`);
      const member = await db.prepare(`SELECT * FROM party_members WHERE id = ?`).bind(res.meta.last_row_id).first();
      return json({ ok: true, member });
    }
    // POST /customers/api/members/:mid          update one person
    // POST /customers/api/members/:mid/remove   take them off the sheet
    const mm = /^\/members\/(\d+)(\/remove)?$/.exec(path);
    if (mm && request.method === 'POST') {
      const mid = Number(mm[1]);
      const before = await db.prepare(`SELECT * FROM party_members WHERE id = ?`).bind(mid).first();
      if (!before) return json({ ok: false, error: 'Not found.' }, 404);
      if (mm[2]) {
        await db.prepare(`DELETE FROM party_members WHERE id = ?`).bind(mid).run();
        await logActivity(db, before.customer_id, `Party sheet: removed ${before.name || before.role}`);
        return json({ ok: true });
      }
      const m = cleanMember(await request.json());
      const keys = Object.keys(m);
      if (keys.length) {
        await db.prepare(`UPDATE party_members SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).bind(...keys.map((k) => m[k]), mid).run();
        for (const k of ['ordered', 'fitted', 'paid', 'picked_up']) {
          if (k in m && m[k] && !before[k]) await logActivity(db, before.customer_id, `Party sheet: ${m.name || before.name || before.role} ${MEMBER_WORDS[k]}`);
        }
      }
      const member = await db.prepare(`SELECT * FROM party_members WHERE id = ?`).bind(mid).first();
      return json({ ok: true, member });
    }
    const m = /^\/customers\/(\d+)(\/activity|\/note)?$/.exec(path);
    if (m) {
      const id = Number(m[1]);
      const sub = m[2] || '';
      if (sub === '/activity' && request.method === 'GET') {
        const { results } = await db.prepare(`SELECT at, what FROM activity WHERE customer_id = ? ORDER BY id DESC LIMIT 60`).bind(id).all();
        return json({ ok: true, activity: results });
      }
      if (sub === '/note' && request.method === 'POST') {
        const { text } = await request.json();
        if (!String(text || '').trim()) return json({ ok: false, error: 'Empty note.' }, 400);
        await logActivity(db, id, String(text).trim().slice(0, 1000));
        await db.prepare(`UPDATE customers SET updated_at = datetime('now') WHERE id = ?`).bind(id).run();
        return json({ ok: true });
      }
      if (!sub && request.method === 'POST') {
        const before = await db.prepare(`SELECT * FROM customers WHERE id = ?`).bind(id).first();
        if (!before) return json({ ok: false, error: 'Not found.' }, 404);
        const c = clean(await request.json());
        if (c.status && c.status !== before.status && !('follow_up_on' in c)) c.follow_up_on = followUpFor(c.status);
        if ('optin' in c) { if (c.optin && !before.optin) c.optin_at = new Date().toISOString().slice(0, 19).replace('T', ' '); }
        const keys = Object.keys(c);
        if (!keys.length) return json({ ok: true });
        await db.prepare(`UPDATE customers SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`)
          .bind(...keys.map((k) => c[k]), id).run();
        const notes = [];
        if (c.status && c.status !== before.status) notes.push(`Moved to ${STAGE_WORDS[c.status] || c.status}`);
        if ('appointment_at' in c && c.appointment_at !== before.appointment_at && c.appointment_at) notes.push(`Appointment set for ${c.appointment_at.replace('T', ' ')}`);
        if (c.optin && !before.optin) notes.push('Said yes to emails (recorded in store)');
        if ('optin' in c && !c.optin && before.optin) notes.push('Emails: unticked (remove them in Mailchimp if they asked)');
        for (const n of notes) await logActivity(db, id, n);
        const after = await db.prepare(`SELECT * FROM customers WHERE id = ?`).bind(id).first();
        // Keep Mailchimp in step for people who said yes: new yes, or a new wedding date / type.
        if (after.optin && after.email && (!before.optin || before.wedding_date !== after.wedding_date || before.type !== after.type || before.email !== after.email)) {
          const [firstName, ...rest] = after.name.split(' ');
          context.waitUntil(mailchimpUpsert(context.env, { email: after.email, firstName, lastName: rest.join(' '), tags: customerTags(after) }).catch((e) => console.error('Mailchimp failed:', e)));
        }
        return json({ ok: true, customer: after });
      }
    }
    return json({ ok: false, error: 'Unknown request.' }, 404);
  } catch (err) {
    console.error('Customers API error:', err);
    return json({ ok: false, error: 'Something went wrong.' }, 500);
  }
}

const MEMBER_FIELDS = ['name', 'role', 'phone', 'jacket', 'pant', 'shirt', 'colour', 'notes', 'custom', 'ordered', 'fitted', 'paid', 'picked_up'];
const MEMBER_WORDS = { ordered: 'ordered', fitted: 'fitted', paid: 'paid', picked_up: 'picked up' };

function cleanMember(body) {
  const out = {};
  for (const k of MEMBER_FIELDS) {
    if (!(k in body)) continue;
    out[k] = ['custom', 'ordered', 'fitted', 'paid', 'picked_up'].includes(k) ? (body[k] ? 1 : 0) : String(body[k] ?? '').trim().slice(0, k === 'notes' ? 1000 : 120);
  }
  return out;
}

function clean(body) {
  const out = {};
  for (const k of EDITABLE) {
    if (!(k in body)) continue;
    let v = body[k];
    if (k === 'custom' || k === 'optin') v = v ? 1 : 0;
    else if (k === 'party_size') v = Math.max(0, Math.min(40, parseInt(v, 10) || 0));
    else if (k === 'status') { if (!STATUSES.includes(v)) continue; }
    else if (k === 'follow_up_on') { v = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) || v === 'none' ? String(v) : ''; }
    else v = String(v ?? '').trim().slice(0, k === 'notes' ? 4000 : 300);
    if (k === 'email') v = v.toLowerCase();
    out[k] = v;
  }
  return out;
}

async function logActivity(db, id, what) {
  await db.prepare(`INSERT INTO activity (customer_id, what) VALUES (?, ?)`).bind(id, what).run();
}

/* ── Responses ───────────────────────────────────────────────────────────── */

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...NO_INDEX, 'Content-Type': 'application/json' } });
}

function html(body, status = 200) {
  return new Response(body, { status, headers: { ...NO_INDEX, 'Content-Type': 'text/html; charset=utf-8' } });
}

function redirect(to) {
  return new Response(null, { status: 302, headers: { ...NO_INDEX, Location: to } });
}

function loginPage(err) {
  const msg = err === 'wrong' ? '<p class="err">That passcode didn’t match. Try again.</p>'
    : err === 'wait' ? '<p class="err">Too many tries. Wait 15 minutes, then try again.</p>' : '';
  return page('Sign in', `
    <h1>Customers</h1>
    <p>Enter the store passcode. This computer will stay signed in.</p>
    ${msg}
    <form method="post" action="/customers/login">
      <input type="password" name="passcode" autocomplete="current-password" autofocus aria-label="Passcode" placeholder="Passcode">
      <button type="submit">Sign in</button>
    </form>`);
}

function page(title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${title} · Thomas Jeffery</title>
<link rel="icon" href="/favicon.svg">
<link href="https://fonts.googleapis.com/css2?family=Lato:wght@300;400;700&display=swap" rel="stylesheet">
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#F5F0EB;font-family:Lato,Arial,sans-serif;color:#1C2B39;font-size:20px}
main{background:#FFFDFA;border:2px solid #E3DBD1;border-radius:18px;padding:44px 48px;width:min(520px,92vw);text-align:center}
h1{font-weight:400;font-size:34px;margin:0 0 10px}p{color:#6F665E;line-height:1.5}
input{width:100%;box-sizing:border-box;font-size:24px;padding:16px;border:2px solid #1C2B39;border-radius:12px;margin:18px 0 14px;font-family:inherit}
button{width:100%;font-size:22px;padding:16px;border:0;border-radius:12px;background:#1C2B39;color:#F5F0EB;font-family:inherit;cursor:pointer}
.err{color:#7A1E22;font-weight:700}
</style></head><body><main>${inner}</main></body></html>`;
}
