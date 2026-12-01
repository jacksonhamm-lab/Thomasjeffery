/**
 * Tim's customer list: storage helpers (Cloudflare D1, bound as CUSTOMERS_DB).
 *
 * The schema is created on first use, so a new database needs no migration step.
 * Customer data never lives in this repo: it is in D1 only (the past-bookings
 * import is run from a local file outside the repo).
 *
 * Stages a customer moves through:
 *   new        booked on the website, nobody has replied yet  -> "Needs a reply"
 *   waiting    the store replied, the customer hasn't confirmed
 *   booked     a time is agreed
 *   came_in    visited, hasn't ordered
 *   quote      quote or contract given (wedding parties), waiting on their decision
 *   fitted     the party's fittings are done; the order is placed after this
 *   ordered    order placed
 *   paid       paid in full
 *   picked_up  collected, done
 *   cancelled / missed / removed
 */

export const STATUSES = ['new', 'waiting', 'booked', 'came_in', 'quote', 'fitted', 'ordered', 'paid', 'picked_up', 'cancelled', 'missed', 'removed'];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    contact TEXT DEFAULT '',
    email TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    type TEXT DEFAULT '',
    service TEXT DEFAULT '',
    custom INTEGER DEFAULT 0,
    requested TEXT DEFAULT '',
    status TEXT DEFAULT 'new',
    appointment_at TEXT DEFAULT '',
    appointment_note TEXT DEFAULT '',
    wedding_date TEXT DEFAULT '',
    party_size INTEGER DEFAULT 0,
    notes TEXT DEFAULT '',
    source TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS customers_email ON customers(email)`,
  `CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    at TEXT DEFAULT (datetime('now')),
    what TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS activity_customer ON activity(customer_id)`,
  `CREATE TABLE IF NOT EXISTS party_members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    name TEXT DEFAULT '',
    role TEXT DEFAULT 'Groomsman',
    phone TEXT DEFAULT '',
    jacket TEXT DEFAULT '',
    pant TEXT DEFAULT '',
    shirt TEXT DEFAULT '',
    colour TEXT DEFAULT '',
    custom INTEGER DEFAULT 0,
    ordered INTEGER DEFAULT 0,
    fitted INTEGER DEFAULT 0,
    paid INTEGER DEFAULT 0,
    picked_up INTEGER DEFAULT 0,
    notes TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS party_customer ON party_members(customer_id)`,
  `CREATE TABLE IF NOT EXISTS login_attempts (
    ip TEXT NOT NULL,
    at TEXT DEFAULT (datetime('now'))
  )`,
];

// Columns added after the first release. ALTER fails harmlessly once a column exists.
const ADDED_COLUMNS = [
  `ALTER TABLE customers ADD COLUMN follow_up_on TEXT DEFAULT ''`,
  `ALTER TABLE customers ADD COLUMN optin INTEGER DEFAULT 0`,
  `ALTER TABLE customers ADD COLUMN optin_at TEXT DEFAULT ''`,
];

let schemaReady = false;

export async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  const cols = (await db.prepare(`PRAGMA table_info(customers)`).all()).results.map((c) => c.name);
  for (const sql of ADDED_COLUMNS) {
    const col = /ADD COLUMN (\w+)/.exec(sql)[1];
    if (!cols.includes(col)) await db.prepare(sql).run();
  }
  schemaReady = true;
}

/** YYYY-MM-DD, n days after a YYYY-MM-DD (or today in Calgary). */
export function addDaysIso(n, from = calgaryToday()) {
  const [y, m, d] = from.slice(0, 10).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

/** When to follow up after a stage change. Empty means no reminder. */
export function followUpFor(status) {
  if (status === 'came_in' || status === 'quote') return addDaysIso(14);
  if (status === 'waiting') return addDaysIso(7);
  if (status === 'missed') return addDaysIso(2);
  return '';
}

/** Today's date in Calgary as YYYY-MM-DD. */
export function calgaryToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/**
 * Save a website booking. One card per person: if the email is already on file,
 * the existing card goes back to "Needs a reply" with the new request noted.
 */
export async function saveBooking(db, d) {
  await ensureSchema(db);
  const name = `${d.firstName} ${d.lastName}`.trim();
  const type = d.service === 'booking' ? '' : cap(d.service);
  const asked = [d.preferredDay, d.preferredTime].filter(Boolean).join(', ');
  const custom = d.customAppointment && d.customAppointment !== 'No' ? 1 : 0;
  const optin = d.optin ? 1 : 0;
  const today = calgaryToday();
  const email = String(d.email || '').trim().toLowerCase();

  const existing = email
    ? await db.prepare(`SELECT id, notes FROM customers WHERE lower(email) = ? AND status != 'removed' ORDER BY id DESC LIMIT 1`).bind(email).first()
    : null;

  const wedding = d.weddingDate || '';
  const party = d.partySize || 0;
  const role = d.role && d.role !== 'Groom' ? d.role : '';
  const notes = [role ? `Booked as: ${role}` : '', d.notes].filter(Boolean).join('. ');
  const what = `Booked on the website: ${[type, d.appointmentType].filter(Boolean).join(', ') || 'appointment'}${asked ? ` (asked for ${asked})` : ''}${role ? `. Booking as ${role.toLowerCase()}` : ''}${notes && d.notes ? `. Notes: ${d.notes}` : ''}${optin ? '. Said yes to emails' : ''}`;

  if (existing) {
    await db.batch([
      db.prepare(`UPDATE customers SET status = 'new', requested = ?, appointment_note = ?, phone = CASE WHEN ? != '' THEN ? ELSE phone END,
        wedding_date = CASE WHEN ? != '' THEN ? ELSE wedding_date END, party_size = CASE WHEN ? > 0 THEN ? ELSE party_size END,
        optin = CASE WHEN ? = 1 THEN 1 ELSE optin END, optin_at = CASE WHEN ? = 1 AND optin = 0 THEN datetime('now') ELSE optin_at END,
        follow_up_on = '', updated_at = datetime('now') WHERE id = ?`)
        .bind(today, asked ? `Asked for ${asked}` : '', d.phone || '', d.phone || '', wedding, wedding, party, party, optin, optin, existing.id),
      db.prepare(`INSERT INTO activity (customer_id, what) VALUES (?, ?)`).bind(existing.id, what),
    ]);
    return existing.id;
  }

  const res = await db.prepare(
    `INSERT INTO customers (name, email, phone, type, service, custom, requested, status, appointment_note, wedding_date, party_size, notes, optin, optin_at, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN datetime('now') ELSE '' END, 'website')`
  ).bind(name, email, d.phone || '', type, d.appointmentType || '', custom, today, asked ? `Asked for ${asked}` : '', wedding, party, notes, optin, optin).run();
  const id = res.meta.last_row_id;
  await db.prepare(`INSERT INTO activity (customer_id, what) VALUES (?, ?)`).bind(id, what).run();
  return id;
}

function cap(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}
