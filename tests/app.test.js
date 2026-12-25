const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

// Ensure deterministic test env vars are set before importing crypto/server
// without touching the user's .env file on disk.
const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || TEST_ENC_KEY;
process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-value';

const { encrypt, decrypt } = require('../crypto');
const app = require('../server');
const {
  mapPrintifyStatus,
  mapEventToStatus,
  serializeOrder,
  sanitizeRawOrder,
  isDelayedShipping,
  describeProblem,
} = app;

describe('AES-256-GCM Token Encryption (crypto.js)', () => {
  it('encrypts and decrypts a token round-trip with unique IVs', () => {
    const original = 'pfy_live_sample_token_1234567890';
    const enc1 = encrypt(original);
    const enc2 = encrypt(original);

    assert.notEqual(enc1, original);
    assert.notEqual(enc1, enc2, 'Each encryption must use a unique random IV');
    assert.equal(decrypt(enc1), original);
    assert.equal(decrypt(enc2), original);
  });

  it('rejects invalid ENCRYPTION_KEY lengths', () => {
    const prev = process.env.ENCRYPTION_KEY;
    try {
      process.env.ENCRYPTION_KEY = 'abcd';
      assert.throws(() => encrypt('secret'), /64-character hex string/);
    } finally {
      process.env.ENCRYPTION_KEY = prev;
    }
  });

  it('rejects missing ENCRYPTION_KEY', () => {
    const prev = process.env.ENCRYPTION_KEY;
    try {
      delete process.env.ENCRYPTION_KEY;
      assert.throws(() => encrypt('secret'), /ENCRYPTION_KEY is not set/);
    } finally {
      process.env.ENCRYPTION_KEY = prev;
    }
  });

  it('rejects malformed or tampered ciphertext', () => {
    assert.throws(() => decrypt('c2hvcnQ='), /malformed/);
    const enc = encrypt('valid-token');
    const buf = Buffer.from(enc, 'base64');
    buf[buf.length - 1] ^= 0xff; // Flip last byte
    assert.throws(() => decrypt(buf.toString('base64')));
  });
});

describe('Order Normalization & Shipping Delay Detection (server.js)', () => {
  it('normalizes Printify order statuses correctly', () => {
    assert.equal(mapPrintifyStatus('on-hold'), 'problem');
    assert.equal(mapPrintifyStatus('in-production'), 'in_production');
    assert.equal(mapPrintifyStatus('fulfilled'), 'shipped');
    assert.equal(mapPrintifyStatus('canceled'), 'canceled');
    assert.equal(mapPrintifyStatus('pending'), 'new');
  });

  it('maps webhook event types to order statuses', () => {
    assert.equal(mapEventToStatus('order:shipment:created', {}, {}), 'shipped');
    assert.equal(mapEventToStatus('order:shipment:delivered', {}, {}), 'delivered');
    assert.equal(mapEventToStatus('order:updated', { status: 'canceled' }, {}), 'canceled');
  });

  it('flags delayed shipping when unshipped order exceeds threshold', () => {
    const oldDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
    const recentDate = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();

    assert.equal(isDelayedShipping({ status: 'in-production', created_at: oldDate, shipments: [] }), true);
    assert.equal(isDelayedShipping({ status: 'in-production', created_at: recentDate, shipments: [] }), false);
    assert.equal(isDelayedShipping({ status: 'fulfilled', created_at: oldDate, shipments: [{ id: 's1' }] }), false);
  });

  it('sanitizes PII out of raw order payloads', () => {
    const raw = {
      id: 'ord_1',
      status: 'pending',
      address_to: { first_name: 'Jane', email: 'jane@example.com', phone: '555-1234' },
      customer: { first_name: 'Jane', last_name: 'Doe', email: 'jane@example.com' },
      line_items: [{ id: 'li_1', quantity: 1 }],
    };
    const sanitized = sanitizeRawOrder(raw);
    assert.equal(sanitized.id, 'ord_1');
    assert.equal(sanitized.address_to, undefined);
    assert.equal(sanitized.customer.email, undefined);
    assert.equal(sanitized.customer.first_name, undefined);
  });

  it('serializes DB order rows into clean API objects', () => {
    const row = {
      id: 'uuid-1',
      printify_order_id: 'pfy-123',
      status: 'shipped',
      tracking_number: '1Z999',
      carrier: 'UPS',
      total: 29.99,
      currency: 'USD',
      created_at: '2026-12-01T00:00:00Z',
    };
    const serialized = serializeOrder(row);
    assert.equal(serialized.printifyOrderId, 'pfy-123');
    assert.equal(serialized.total, 29.99);
    assert.equal(serialized.trackingNumber, '1Z999');
  });

  it('generates problem alerts for delayed shipping', () => {
    const alert = describeProblem('order:updated', {}, {}, 'pfy-999', true);
    assert.ok(alert);
    assert.equal(alert.type, 'delayed_shipping');
  });
});

describe('HTTP Endpoints & Security Controls', () => {
  let server;
  let baseUrl;

  before(async () => {
    await new Promise((resolve) => {
      server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('GET /health returns 200 without sensitive fields', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.ok(body.timestamp);
    assert.equal(body.ENCRYPTION_KEY, undefined);
    assert.equal(body.SUPABASE_SECRET_KEY, undefined);
  });

  it('GET /public-config never exposes server secrets', async () => {
    const res = await fetch(`${baseUrl}/public-config`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(text.includes(TEST_ENC_KEY), false);
    assert.equal(text.includes(process.env.CRON_SECRET), false);
  });

  it('POST /api/cron/digest rejects missing or invalid x-cron-secret with 401', async () => {
    const resMissing = await fetch(`${baseUrl}/api/cron/digest`, { method: 'POST' });
    assert.equal(resMissing.status, 401);

    const resWrong = await fetch(`${baseUrl}/api/cron/digest`, {
      method: 'POST',
      headers: { 'x-cron-secret': 'wrong-secret' },
    });
    assert.equal(resWrong.status, 401);
  });

  it('POST /connect-printify rejects unauthenticated requests with 401', async () => {
    const res = await fetch(`${baseUrl}/connect-printify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ printifyToken: 'short' }),
    });
    assert.equal(res.status, 401);
  });

  it('POST /register enforces Terms & Privacy consent', async () => {
    const res = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', password: 'password123', agreeTerms: false }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.message, /Terms and Privacy Policy/);
  });

  it('POST /contact validates required email and message', async () => {
    const res = await fetch(`${baseUrl}/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Tester' }),
    });
    assert.equal(res.status, 400);
  });

  it('GET /api/printify/capabilities rejects unauthorized users with 401', async () => {
    const res = await fetch(`${baseUrl}/api/printify/capabilities`);
    assert.equal(res.status, 401);
  });

  it('GET /shop-stats rejects unauthorized users with 401', async () => {
    const res = await fetch(`${baseUrl}/shop-stats`);
    assert.equal(res.status, 401);
  });

  it('GET /dashboard.html loads with status 200', async () => {
    const res = await fetch(`${baseUrl}/dashboard.html`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Sellytics/);
    assert.match(html, /dashboard\.js/);
    assert.match(html, /printifyCatalogSection/);
  });

  it('GET /api/printify/blueprints rejects unauthorized requests with 401', async () => {
    const res = await fetch(`${baseUrl}/api/printify/blueprints`);
    assert.equal(res.status, 401);
  });

  it('GET /api/printify/blueprints/:id/providers validates params and requires auth', async () => {
    const bad = await fetch(`${baseUrl}/api/printify/blueprints/abc/providers`);
    assert.equal(bad.status, 400);

    const unauth = await fetch(`${baseUrl}/api/printify/blueprints/5/providers`);
    assert.equal(unauth.status, 401);
  });

  it('GET /api/printify/blueprints/:id/providers/:pid/variants validates params and requires auth', async () => {
    const bad = await fetch(`${baseUrl}/api/printify/blueprints/5/providers/abc/variants`);
    assert.equal(bad.status, 400);

    const unauth = await fetch(`${baseUrl}/api/printify/blueprints/5/providers/99/variants`);
    assert.equal(unauth.status, 401);
  });

  it('GET /sw.js loads and does not reference removed assets', async () => {
    const res = await fetch(`${baseUrl}/sw.js`);
    assert.equal(res.status, 200);
    const sw = await res.text();
    assert.equal(sw.includes('neumorphic.css'), false);
    assert.equal(sw.includes('pin-placeholder'), false);
  });
});
