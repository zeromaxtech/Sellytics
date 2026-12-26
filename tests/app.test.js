const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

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
  fetchShopOrderCount,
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

  it('counts all Printify orders via pagination total instead of capping at 10', async () => {
    const origFetch = global.fetch;
    let requestedUrl = null;
    global.fetch = async (url) => {
      requestedUrl = String(url);
      return new Response(JSON.stringify({ total: 347, data: [{ id: 'only-one' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    try {
      const count = await fetchShopOrderCount('test-token', 'shop-1');
      assert.equal(count, 347);
      assert.match(requestedUrl, /\/shops\/shop-1\/orders\.json\?limit=1&page=1$/);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('walks every page when Printify omits pagination total', async () => {
    const origFetch = global.fetch;
    const urls = [];
    global.fetch = async (url) => {
      const u = new URL(String(url));
      urls.push(u);
      const page = Number(u.searchParams.get('page'));
      const limit = Number(u.searchParams.get('limit'));
      let data = [];
      if (limit === 50) {
        data = page === 1 ? new Array(50).fill({}) : [{}, {}];
      } else {
        data = [{}];
      }
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    try {
      const count = await fetchShopOrderCount('test-token', 'shop-2');
      assert.equal(count, 52);
      assert.equal(urls[0].searchParams.get('limit'), '1');
      assert.equal(urls[1].searchParams.get('page'), '1');
      assert.equal(urls[1].searchParams.get('limit'), '50');
      assert.equal(urls[2].searchParams.get('page'), '2');
    } finally {
      global.fetch = origFetch;
    }
  });
});

describe('Built-in Daily Tips', () => {
  it('returns product, YouTube and Instagram tips without any external AI call', () => {
    const tips = app.buildStaticTips();
    assert.match(tips.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(tips.tips.length, 5);
    assert.equal(tips.social.youtube.length, 5);
    assert.equal(tips.social.instagram.length, 5);
    assert.ok(tips.tips.every((t) => typeof t === 'string' && t.length > 0));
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

  it('GET /daily-tips rejects unauthorized users with 401', async () => {
    const res = await fetch(`${baseUrl}/daily-tips`);
    assert.equal(res.status, 401);
  });

  it('POST /auth/refresh validates the refresh token', async () => {
    const missing = await fetch(`${baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).message, /refresh token/i);
  });

  it('GET /dashboard.html loads with status 200 and without removed legacy sections', async () => {
    const res = await fetch(`${baseUrl}/dashboard.html`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Sellytics/);
    assert.match(html, /dashboard\.js/);
    assert.match(html, /printifyCatalogSection/);
    for (const removed of [
      'supportModalBackdrop',
      'Trending POD Mockup Ideas Carousel',
      'tshirtScrollContainer',
      'addStoreForm',
      'connectNewStoreBtn',
      'realtimeBadge',
      'addStoreBtn',
      'PINTEREST POD TRENDS CAROUSEL',
      'uses Etsy',
      'uses Etsy &amp; Printify APIs',
      '[YOUR REAL NAME]',
      '[YOUR ADDRESS]',
    ]) {
      assert.equal(html.includes(removed), false, `dashboard.html should not contain ${removed}`);
    }
  });

  it('GET /impressum.html has no leftover placeholder text or Etsy API claim', async () => {
    const res = await fetch(`${baseUrl}/impressum.html`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.equal(html.includes('[YOUR REAL NAME]'), false);
    assert.equal(html.includes('[YOUR ADDRESS]'), false);
    assert.equal(/uses Etsy/i.test(html), false);
    assert.match(html, /Name: Sellytics/);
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
    assert.equal(sw.includes('/img/pin-'), false);
    assert.match(sw, /sellytics-shell-v7/);
  });

  it('dashboard.js uses authFetch for API calls and keeps session refresh support', async () => {
    const res = await fetch(`${baseUrl}/dashboard.js`);
    assert.equal(res.status, 200);
    const js = await res.text();
    assert.match(js, /\/auth\/refresh/);
    assert.match(js, /async function refreshAccessToken/);
    assert.match(js, /async function authFetch/);
    assert.equal(js.includes('addStoreBtn'), false);
    assert.equal(js.includes('tshirtScrollContainer'), false);
  });

  it('store_connections migration enables RLS and guards shop_id from browser roles', () => {
    const sql = fs.readFileSync(
      path.join(__dirname, '..', 'supabase', 'migrations', '000_store_connections.sql'),
      'utf8'
    );
    assert.match(sql, /enable row level security/i);
    assert.match(sql, /create trigger store_connections_protect_fields/i);
    assert.match(sql, /new\.shop_id is distinct from old\.shop_id/i);
    assert.match(sql, /new\.shop_title is distinct from old\.shop_title/i);
    assert.match(sql, /for select[\s\S]*?to authenticated[\s\S]*?auth\.uid\(\) = user_id/i);
  });
});

describe('Optional Brevo Startup & Email Handling', () => {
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

  it('validateEnv allows startup without BREVO_API_KEY and EMAIL_FROM while keeping CRON_SECRET required', () => {
    const baseEnv = {
      ...process.env,
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
      SUPABASE_SECRET_KEY: 'sb_secret_test',
      ENCRYPTION_KEY: TEST_ENC_KEY,
      CRON_SECRET: 'cron-test-secret',
    };
    delete baseEnv.BREVO_API_KEY;
    delete baseEnv.EMAIL_FROM;

    // Run the child outside the repo so dotenv cannot refill a deleted
    // variable (such as CRON_SECRET) from the local .env file.
    const serverPath = require.resolve('../server');
    const childCwd = os.tmpdir();
    const okRun = spawnSync(
      process.execPath,
      ['-e', `const { validateEnv } = require(${JSON.stringify(serverPath)}); validateEnv(); console.log('OK');`],
      { env: baseEnv, cwd: childCwd, encoding: 'utf8' }
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.match(okRun.stdout, /OK/);
    assert.match(okRun.stderr, /WARN: Brevo email is not configured/);

    const noCronEnv = { ...baseEnv };
    delete noCronEnv.CRON_SECRET;
    const failRun = spawnSync(
      process.execPath,
      ['-e', `const { validateEnv } = require(${JSON.stringify(serverPath)}); validateEnv();`],
      { env: noCronEnv, cwd: childCwd, encoding: 'utf8' }
    );
    assert.equal(failRun.status, 1);
    assert.match(failRun.stderr, /CRON_SECRET/);
  });

  it('returns 503 cleanly on /contact and /api/cron/digest when Brevo is missing', async () => {
    const prevKey = process.env.BREVO_API_KEY;
    const prevFrom = process.env.EMAIL_FROM;
    delete process.env.BREVO_API_KEY;
    delete process.env.EMAIL_FROM;

    try {
      const contactRes = await fetch(`${baseUrl}/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'seller@example.com', message: 'Hello' }),
      });
      assert.equal(contactRes.status, 503);
      const contactBody = await contactRes.json();
      assert.match(contactBody.message, /not configured/i);

      const cronRes = await fetch(`${baseUrl}/api/cron/digest`, {
        method: 'POST',
        headers: { 'x-cron-secret': process.env.CRON_SECRET },
      });
      assert.equal(cronRes.status, 503);
      const cronBody = await cronRes.json();
      assert.match(cronBody.message, /not configured/i);
    } finally {
      if (prevKey !== undefined) process.env.BREVO_API_KEY = prevKey;
      if (prevFrom !== undefined) process.env.EMAIL_FROM = prevFrom;
    }
  });

  it('sendEmailBrevo sends expected payload when Brevo is configured', async () => {
    const prevKey = process.env.BREVO_API_KEY;
    const prevFrom = process.env.EMAIL_FROM;
    const origFetch = global.fetch;

    process.env.BREVO_API_KEY = 'xkeysib-test-key';
    process.env.EMAIL_FROM = 'support.sellytics@gmail.com';

    let capturedUrl = null;
    let capturedOpts = null;
    global.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedOpts = opts;
      return new Response(JSON.stringify({ messageId: 'msg-123' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    try {
      const result = await app.sendEmailBrevo({
        to: 'buyer@example.com',
        subject: 'Sellytics Test',
        text: 'Digest body',
      });
      assert.equal(result.messageId, 'msg-123');
      assert.equal(capturedUrl, 'https://api.brevo.com/v3/smtp/email');
      assert.equal(capturedOpts.headers['api-key'], 'xkeysib-test-key');
      const sentBody = JSON.parse(capturedOpts.body);
      assert.equal(sentBody.sender.email, 'support.sellytics@gmail.com');
      assert.equal(sentBody.to[0].email, 'buyer@example.com');
    } finally {
      global.fetch = origFetch;
      if (prevKey === undefined) delete process.env.BREVO_API_KEY;
      else process.env.BREVO_API_KEY = prevKey;
      if (prevFrom === undefined) delete process.env.EMAIL_FROM;
      else process.env.EMAIL_FROM = prevFrom;
    }
  });
});
