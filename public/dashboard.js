// --- Session & token refresh ---
// Supabase access tokens expire after about an hour. Keep the refresh token
// so the dashboard can silently renew the session instead of dying mid-use.
let accessToken = localStorage.getItem('access_token');
let refreshToken = localStorage.getItem('refresh_token');
let refreshInFlight = null;
let realtimeClient = null;

if (!accessToken && !refreshToken) {
  window.location.href = '/index.html';
}

function decodeJwtPayload(token) {
  try {
    const tokenParts = String(token || '').split('.');
    if (tokenParts.length < 2) return null;
    return JSON.parse(atob(tokenParts[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch (err) {
    return null;
  }
}

function isTokenExpiringSoon(token, skewSeconds = 60) {
  const payload = decodeJwtPayload(token);
  return Boolean(
    payload &&
    Number.isFinite(payload.exp) &&
    payload.exp * 1000 <= Date.now() + skewSeconds * 1000
  );
}

function redirectToLogin() {
  localStorage.removeItem('access_token');
  localStorage.removeItem('refresh_token');
  sessionStorage.clear();
  window.location.href = '/index.html';
}

async function refreshAccessToken() {
  if (!refreshToken) {
    const err = new Error('Session expired. Please log in again.');
    err.sessionExpired = true;
    throw err;
  }

  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      const res = await fetch('/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.session || !data.session.access_token) {
        const err = new Error(data.message || 'Session expired. Please log in again.');
        err.sessionExpired = res.status === 400 || res.status === 401;
        throw err;
      }

      accessToken = data.session.access_token;
      refreshToken = data.session.refresh_token || refreshToken;
      localStorage.setItem('access_token', accessToken);
      localStorage.setItem('refresh_token', refreshToken);

      // Keep Supabase Realtime authenticated with the renewed token.
      if (realtimeClient && realtimeClient.realtime && realtimeClient.realtime.setAuth) {
        Promise.resolve(realtimeClient.realtime.setAuth(accessToken)).catch(() => {});
      }
      return accessToken;
    })().finally(() => {
      refreshInFlight = null;
    });
  }

  return refreshInFlight;
}

function withAuth(init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', `Bearer ${accessToken}`);
  return { ...init, headers };
}

async function authFetch(input, init = {}) {
  if (!accessToken || (refreshToken && isTokenExpiringSoon(accessToken))) {
    try {
      await refreshAccessToken();
    } catch (err) {
      if (err.sessionExpired) redirectToLogin();
      throw err;
    }
  }

  let res = await fetch(input, withAuth(init));

  if (res.status === 401) {
    if (!refreshToken) {
      redirectToLogin();
      return res;
    }
    try {
      await refreshAccessToken();
    } catch (err) {
      if (err.sessionExpired) redirectToLogin();
      throw err;
    }
    res = await fetch(input, withAuth(init));
    if (res.status === 401) redirectToLogin();
  }

  return res;
}

// Populate user profile info from JWT
try {
  const payload = accessToken ? decodeJwtPayload(accessToken) : null;
  if (payload) {
    const email = payload.email || 'seller@sellytics.com';
    const initial = email.charAt(0).toUpperCase();
    const name = email.split('@')[0];

    const userEmailBadge = document.getElementById('userEmailBadge');
    if (userEmailBadge) userEmailBadge.textContent = email;

    const userQuickName = document.getElementById('userQuickName');
    if (userQuickName) userQuickName.textContent = name;

    const welcomeGreeting = document.getElementById('welcomeGreeting');
    if (welcomeGreeting) welcomeGreeting.textContent = `Welcome back, ${name}`;

    const panelUserName = document.getElementById('panelUserName');
    if (panelUserName) panelUserName.textContent = name;

    const panelUserEmail = document.getElementById('panelUserEmail');
    if (panelUserEmail) panelUserEmail.textContent = email;

    const userAvatarSmall = document.getElementById('userAvatarSmall');
    if (userAvatarSmall) userAvatarSmall.textContent = initial;

    const userAvatarBig = document.getElementById('userAvatarBig');
    if (userAvatarBig) userAvatarBig.textContent = initial;
  }
} catch (e) {
  console.warn('Could not parse user session:', e);
}

const connectView = document.getElementById('connectView');
const storeView = document.getElementById('storeView');
const statusEl = document.getElementById('status');

document.getElementById('connectPrintifyBtn').addEventListener('click', () => {
  document.getElementById('printifyForm').style.display = 'block';
});

document.getElementById('savePrintifyBtn').addEventListener('click', async () => {
  const token = document.getElementById('printifyToken').value;

  const res = await authFetch('/connect-printify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ printifyToken: token }),
  });
  const data = await res.json();
  statusEl.textContent = data.message;

  // Refresh so the dashboard switches to the store view once connected
  if (res.ok) loadShopStats();
});

async function loadShopStats() {
  try {
    const res = await authFetch('/shop-stats');
    const data = await res.json();

    if (data.connected && data.shopTitle) {
      renderStore(data);
    } else if (data.error) {
      statusEl.textContent = data.error;
    } else {
      statusEl.textContent = 'No stores connected yet.';
    }
  } catch (err) {
    // Offline PWA: keep the cached shell visible instead of leaving an
    // unhandled promise rejection.
    statusEl.textContent = 'Could not reach the server. Check your connection and try again.';
  }
}

// A connected store fills the dashboard with its own view
function renderStore(data) {
  connectView.style.display = 'none';
  storeView.style.display = 'block';
  document.getElementById('storeName').textContent = data.shopTitle;
  document.getElementById('orderCount').textContent = data.recentOrderCount ?? 0;

  const activeStoreCount = document.getElementById('activeStoreCount');
  if (activeStoreCount) activeStoreCount.textContent = '1';

  const metricStoreStatus = document.getElementById('metricStoreStatus');
  if (metricStoreStatus) metricStoreStatus.textContent = 'Connected';

  const errorEl = document.getElementById('storeError');
  if (data.error) {
    errorEl.textContent = data.error;
    errorEl.style.display = 'block';
  }
}

loadShopStats();

// --- Live Orders ---
const STATUS_LABELS = {
  new: 'New',
  in_production: 'In production',
  shipped: 'Shipped',
  delivered: 'Delivered',
  problem: 'Needs attention',
  canceled: 'Canceled',
};

let orders = [];
let ordersUserId = null;
let ordersPollTimer = null;
let ordersRealtimeOk = false;
let ordersChannel = null;
let appConfig = null;

function setLiveStatus(message) {
  const el = document.getElementById('liveOrdersStatus');
  if (el) el.textContent = message;
}

function formatOrderDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatOrderMoney(total, currency) {
  if (total === null || total === undefined || Number.isNaN(Number(total))) return '—';
  return `${Number(total).toFixed(2)} ${currency || ''}`.trim();
}

function orderCard(order) {
  const status = order.status || 'new';
  const statusLabel = STATUS_LABELS[status] || status;
  const orderNumber = String(order.printifyOrderId || '').slice(-8) || '—';
  const tracking = order.trackingNumber
    ? `<span>Tracking: <strong>${escapeHtml(order.trackingNumber)}</strong></span>`
    : '';
  const carrier = order.carrier
    ? `<span>Carrier: <strong>${escapeHtml(order.carrier)}</strong></span>`
    : '';
  const printifyStatus = order.printifyStatus
    ? `<span>Printify: <strong>${escapeHtml(order.printifyStatus)}</strong></span>`
    : '';
  const cancelButton = order.cancellable
    ? `<div class="order-actions">
         <button type="button" class="order-cancel-btn"
           data-order-id="${escapeHtml(order.id)}"
           data-order-label="#${escapeHtml(orderNumber)}">Cancel order</button>
       </div>`
    : '';

  return `
    <article class="order-card">
      <div class="order-card-top">
        <div>
          <div class="order-id">Order #${escapeHtml(orderNumber)}</div>
          <div class="order-date">${escapeHtml(formatOrderDate(order.createdAt))}</div>
        </div>
        <span class="order-status status-${escapeHtml(status.replace(/[^a-z_]/g, ''))}">${escapeHtml(statusLabel)}</span>
      </div>
      <div class="order-meta">
        <span>Total: <strong>${escapeHtml(formatOrderMoney(order.total, order.currency))}</strong></span>
        ${tracking}
        ${carrier}
        ${printifyStatus}
      </div>
      ${cancelButton}
    </article>
  `;
}

function renderOrders() {
  const list = document.getElementById('liveOrdersList');
  if (!list) return;

  const sorted = [...orders].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );

  if (!sorted.length) {
    list.innerHTML =
      '<p class="orders-empty">No orders yet. New Printify orders will appear here.</p>';
    return;
  }

  list.innerHTML = sorted.map(orderCard).join('');
  list.querySelectorAll('.order-cancel-btn').forEach((button) => {
    button.addEventListener('click', () => {
      cancelOrder(button.dataset.orderId, button.dataset.orderLabel, button);
    });
  });
}

function dbRowToOrder(row) {
  return {
    id: row.id,
    storeId: row.store_id,
    printifyOrderId: row.printify_order_id,
    status: row.status,
    printifyStatus: row.raw && row.raw.status ? row.raw.status : null,
    trackingNumber: row.tracking_number,
    carrier: row.carrier,
    total: row.total,
    currency: row.currency,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cancellable: false,
  };
}

function upsertOrder(order) {
  const index = orders.findIndex(
    (item) => item.id === order.id || item.printifyOrderId === order.printifyOrderId,
  );
  if (index >= 0) {
    orders[index] = { ...orders[index], ...order };
  } else {
    orders.push(order);
  }
  renderOrders();
}

async function loadOrders() {
  try {
    const res = await authFetch('/orders');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Could not load orders');

    ordersUserId = data.userId;
    orders = data.orders || [];
    renderOrders();
    return data;
  } catch (err) {
    setLiveStatus(`Could not load orders: ${err.message}`);
    return null;
  }
}

function startOrdersPolling() {
  if (ordersPollTimer) return;
  ordersPollTimer = setInterval(loadOrders, 30000);
}

function stopOrdersPolling() {
  if (!ordersPollTimer) return;
  clearInterval(ordersPollTimer);
  ordersPollTimer = null;
}

async function setupOrdersRealtime() {
  let config = null;
  try {
    const res = await fetch('/public-config');
    config = await res.json();
    appConfig = config;
  } catch (err) {
    config = appConfig;
  }

  if (
    !config ||
    !config.supabaseUrl ||
    !config.supabaseAnonKey ||
    !window.supabase ||
    !ordersUserId
  ) {
    setLiveStatus('Live updates unavailable — refreshing every 30 seconds.');
    startOrdersPolling();
    return;
  }

  const client = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey);
  realtimeClient = client;

  try {
    if (client.realtime && client.realtime.setAuth) {
      await client.realtime.setAuth(accessToken);
    }
  } catch (err) {
    // Realtime auth is best effort; RLS still blocks unauthorised rows.
  }

  ordersChannel = client
    .channel(`orders-feed-${ordersUserId}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'orders_feed',
        filter: `user_id=eq.${ordersUserId}`,
      },
      (payload) => {
        if (payload.eventType === 'DELETE' && payload.old) {
          orders = orders.filter((order) => order.id !== payload.old.id);
          renderOrders();
        } else if (payload.new) {
          upsertOrder(dbRowToOrder(payload.new));
        }
      },
    )
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        ordersRealtimeOk = true;
        stopOrdersPolling();
        setLiveStatus('Live — new order updates appear automatically.');
      } else if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status)) {
        ordersRealtimeOk = false;
        setLiveStatus('Live updates reconnecting — refreshing every 30 seconds.');
        startOrdersPolling();
      }
    });

  // If Realtime never subscribes, polling keeps the feed usable.
  setTimeout(() => {
    if (!ordersRealtimeOk) startOrdersPolling();
  }, 8000);
}

async function cancelOrder(orderId, orderLabel, button) {
  if (!orderId) return;
  if (!confirm(`Cancel ${orderLabel || 'this order'} at Printify? This cannot be undone.`)) {
    return;
  }

  button.disabled = true;
  button.textContent = 'Canceling…';

  try {
    const res = await authFetch(`/orders/${encodeURIComponent(orderId)}/cancel`, {
      method: 'POST',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Could not cancel this order');

    const existing = orders.find((order) => order.id === orderId) || {
      id: orderId,
      printifyOrderId: orderId,
    };
    upsertOrder({
      ...existing,
      status: 'canceled',
      printifyStatus: 'canceled',
      cancellable: false,
      updatedAt: new Date().toISOString(),
    });
    setLiveStatus(data.message || 'Order canceled.');
  } catch (err) {
    alert(err.message);
    button.disabled = false;
    button.textContent = 'Cancel order';
  }
}

async function initLiveOrders() {
  const data = await loadOrders();
  if (!data) return;

  if (!data.orders.length) {
    setLiveStatus('No orders yet. Enable live updates to receive new ones.');
  } else {
    setLiveStatus('Orders loaded. Connecting to live updates…');
  }

  await setupOrdersRealtime();
}

// --- Web push alerts ---
function pushSupported() {
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

function setPushButton(label, disabled) {
  const button = document.getElementById('enablePushBtn');
  if (!button) return;
  button.textContent = label;
  button.disabled = Boolean(disabled);
}

async function getAppConfig() {
  if (appConfig) return appConfig;
  try {
    const res = await fetch('/public-config');
    appConfig = await res.json();
  } catch (err) {
    appConfig = null;
  }
  return appConfig;
}

async function refreshPushButton() {
  if (!document.getElementById('enablePushBtn')) return;

  if (!pushSupported()) {
    setPushButton('Alerts not supported', true);
    return;
  }

  if (Notification.permission === 'denied') {
    setPushButton('Alerts blocked', true);
    return;
  }

  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = registration
      ? await registration.pushManager.getSubscription()
      : null;

    if (subscription) {
      // Keep it clickable: re-posting the existing subscription repairs
      // the server row if the browser was previously pruned (410/404).
      setPushButton('Alerts on', false);
    } else {
      setPushButton('Enable alerts', false);
    }
  } catch (err) {
    setPushButton('Enable alerts', false);
  }
}

async function enablePushNotifications() {
  if (!pushSupported()) {
    alert('This browser does not support web push notifications.');
    return;
  }

  if (
    window.SellyticsPWA &&
    window.SellyticsPWA.isIOS() &&
    !window.SellyticsPWA.isStandalone()
  ) {
    alert(
      'On iPhone, first add Sellytics to your Home Screen (Share → Add to Home Screen), then open it from there and tap Enable alerts again.',
    );
    return;
  }

  const config = await getAppConfig();
  if (!config || !config.vapidPublicKey) {
    alert('Push notifications are not configured on the server yet. Add VAPID keys in your Render environment settings and redeploy.');
    return;
  }

  setPushButton('Enabling…', true);

  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      setPushButton(permission === 'denied' ? 'Alerts blocked' : 'Enable alerts', permission === 'denied');
      setLiveStatus('Notifications were not enabled.');
      return;
    }

    const registration = await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();

    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: window.SellyticsPWA.urlBase64ToUint8Array(
          config.vapidPublicKey,
        ),
      });
    }

    const res = await authFetch('/push/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ subscription: subscription.toJSON() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Could not save the push subscription');

    setPushButton('Alerts on', false);
    setLiveStatus('Push alerts are enabled for this browser.');
  } catch (err) {
    alert(err.message);
    setPushButton('Enable alerts', false);
  }
}

document.getElementById('registerWebhooksBtn')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = 'Enabling…';
  setLiveStatus('Registering Printify webhooks…');

  try {
    const res = await authFetch('/webhooks/register', {
      method: 'POST',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Could not register webhooks');

    const parts = [
      `${data.created.length} created`,
      `${data.skipped.length} already active`,
    ];
    if (data.errors && data.errors.length) parts.push(`${data.errors.length} failed`);
    setLiveStatus(`Webhooks: ${parts.join(', ')}. ${data.note || ''}`.trim());
  } catch (err) {
    setLiveStatus(`Webhook registration failed: ${err.message}`);
  } finally {
    button.disabled = false;
    button.textContent = 'Enable live updates';
  }
});

document.getElementById('enablePushBtn')?.addEventListener('click', enablePushNotifications);
refreshPushButton();

initLiveOrders();

document.getElementById('sendDigestBtn').addEventListener('click', async () => {
  const res = await authFetch('/send-digest', {
    method: 'POST',
  });
  const data = await res.json();
  alert(data.message);
});

// --- Daily tips ---
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  // innerHTML escapes &, < and > but not quotes; quote-escape as well so
  // the same helper is safe inside attributes.
  return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Tips are built into the server; no external AI service is called.
async function loadDailyTips() {
  try {
    const res = await authFetch('/daily-tips');
    const data = await res.json();

    const insightGrid = document.getElementById('insightGrid');
    if (data.tips && data.tips.length && insightGrid) {
      insightGrid.innerHTML = data.tips.map(
        (tip, i) =>
          `<div class="insight-card"><span class="tip-num">${i + 1}</span>` +
          `<p>${escapeHtml(tip)}</p></div>`,
      ).join('');
    }

    if (data.social) {
      renderTipList('youtubeTips', data.social.youtube);
      renderTipList('instagramTips', data.social.instagram);
    }
  } catch (err) {
    // Keep the built-in fallback content
  }
}

function renderTipList(id, items) {
  if (!items || !items.length) return;
  document.getElementById(id).innerHTML = items
    .map((tip) => `<li>${escapeHtml(tip)}</li>`)
    .join('');
}

loadDailyTips();

// --- Log out ---
function logoutUser() {
  localStorage.removeItem('access_token');
  localStorage.removeItem('refresh_token');
  sessionStorage.clear();
  window.location.href = '/index.html';
}

const logoutBtn = document.getElementById('logoutBtn');
if (logoutBtn) logoutBtn.addEventListener('click', logoutUser);

const accountLogoutBtn = document.getElementById('accountLogoutBtn');
if (accountLogoutBtn) accountLogoutBtn.addEventListener('click', logoutUser);

// --- Delete account and data ---
document.getElementById('deleteAccountBtn').addEventListener('click', async () => {
  if (!confirm('Delete your account and all stored data? This cannot be undone.')) return;

  const res = await authFetch('/delete-account', {
    method: 'POST',
  });
  const data = await res.json();

  if (res.ok) {
    localStorage.removeItem('access_token');
    localStorage.removeItem('refresh_token');
    window.location.href = '/index.html';
  } else {
    alert(data.message || 'Account deletion failed');
  }
});

// --- iOS "Add to Home Screen" hint ---
const iosInstallHint = document.getElementById('iosInstallHint');
if (
  iosInstallHint &&
  window.SellyticsPWA &&
  window.SellyticsPWA.isIOS() &&
  !window.SellyticsPWA.isStandalone() &&
  localStorage.getItem('ios-install-hint-dismissed') !== '1'
) {
  iosInstallHint.style.display = 'flex';
}

const iosInstallDismiss = document.getElementById('iosInstallDismiss');
if (iosInstallDismiss) {
  iosInstallDismiss.addEventListener('click', () => {
    localStorage.setItem('ios-install-hint-dismissed', '1');
    iosInstallHint.style.display = 'none';
  });
}

// --- Printify Catalog Browser (Phase 3) ---
const loadCatalogBtn = document.getElementById('loadCatalogBtn');
const catalogSearchBtn = document.getElementById('catalogSearchBtn');
const catalogSearchInput = document.getElementById('catalogSearchInput');
const catalogStatus = document.getElementById('catalogStatus');
const catalogBlueprintsGrid = document.getElementById('catalogBlueprintsGrid');
const catalogProvidersBox = document.getElementById('catalogProvidersBox');
const catalogSelectedBpTitle = document.getElementById('catalogSelectedBpTitle');
const catalogProvidersStatus = document.getElementById('catalogProvidersStatus');
const catalogProvidersRow = document.getElementById('catalogProvidersRow');
const catalogVariantsBox = document.getElementById('catalogVariantsBox');
const catalogVariantsTitle = document.getElementById('catalogVariantsTitle');
const catalogVariantsStatus = document.getElementById('catalogVariantsStatus');
const catalogColorsRow = document.getElementById('catalogColorsRow');
const catalogSizesRow = document.getElementById('catalogSizesRow');
const catalogVariantsList = document.getElementById('catalogVariantsList');

let activeBlueprintId = null;
let activeProviderId = null;
let loadedVariantsData = null;
let selectedColorFilter = null;

function setCatalogMessage(el, text, isError = false) {
  if (!el) return;
  el.textContent = text;
  el.style.color = isError ? 'var(--rose)' : 'var(--text-muted)';
}

async function fetchCatalogBlueprints(query = '') {
  if (!catalogBlueprintsGrid) return;
  setCatalogMessage(catalogStatus, 'Loading Printify blueprints...');
  if (loadCatalogBtn) loadCatalogBtn.disabled = true;
  if (catalogSearchBtn) catalogSearchBtn.disabled = true;
  catalogProvidersBox.style.display = 'none';
  catalogVariantsBox.style.display = 'none';

  try {
    const qs = query ? `?q=${encodeURIComponent(query)}&limit=40` : '?limit=40';
    const res = await authFetch(`/api/printify/blueprints${qs}`);
    const data = await res.json();
    if (!res.ok) {
      setCatalogMessage(catalogStatus, data.message || 'Could not load Printify catalog.', true);
      catalogBlueprintsGrid.style.display = 'none';
      return;
    }

    const blueprints = data.blueprints || [];
    if (blueprints.length === 0) {
      setCatalogMessage(catalogStatus, 'No blueprints matched your search.');
      catalogBlueprintsGrid.style.display = 'none';
      return;
    }

    setCatalogMessage(
      catalogStatus,
      `Showing ${blueprints.length} of ${data.total} blueprints. Select one to view print providers.`
    );
    catalogBlueprintsGrid.style.display = 'grid';
    catalogBlueprintsGrid.innerHTML = blueprints
      .map((bp) => {
        const imgHtml = bp.image
          ? `<img class="catalog-bp-img" src="${escapeHtml(bp.image)}" alt="${escapeHtml(bp.title)}" loading="lazy">`
          : '';
        const meta = [bp.brand, bp.model].filter(Boolean).join(' • ');
        return `
          <button type="button" class="catalog-bp-card" data-blueprint-id="${escapeHtml(bp.id)}" data-blueprint-title="${escapeHtml(bp.title)}">
            ${imgHtml}
            <strong style="font-size: 0.85rem; color: var(--text-main);">${escapeHtml(bp.title)}</strong>
            ${meta ? `<span style="font-size: 0.75rem; color: var(--text-muted);">${escapeHtml(meta)}</span>` : ''}
          </button>
        `;
      })
      .join('');
  } catch (err) {
    setCatalogMessage(catalogStatus, 'Network error while loading blueprints.', true);
  } finally {
    if (loadCatalogBtn) loadCatalogBtn.disabled = false;
    if (catalogSearchBtn) catalogSearchBtn.disabled = false;
  }
}

async function fetchBlueprintProviders(blueprintId, blueprintTitle) {
  activeBlueprintId = blueprintId;
  activeProviderId = null;
  catalogProvidersBox.style.display = 'block';
  catalogVariantsBox.style.display = 'none';
  catalogSelectedBpTitle.textContent = `Print Providers for: ${blueprintTitle}`;
  setCatalogMessage(catalogProvidersStatus, 'Loading print providers...');
  catalogProvidersRow.innerHTML = '';

  try {
    const res = await authFetch(`/api/printify/blueprints/${encodeURIComponent(blueprintId)}/providers`);
    const data = await res.json();
    if (!res.ok) {
      setCatalogMessage(catalogProvidersStatus, data.message || 'Could not load print providers.', true);
      return;
    }

    const providers = data.providers || [];
    if (providers.length === 0) {
      setCatalogMessage(catalogProvidersStatus, 'No print providers available for this blueprint.');
      return;
    }

    setCatalogMessage(catalogProvidersStatus, `${providers.length} print provider(s) found. Select one to inspect colors & sizes.`);
    catalogProvidersRow.innerHTML = providers
      .map((p) => {
        const loc = p.location && p.location.country ? ` (${p.location.country})` : '';
        return `
          <button type="button" class="catalog-pill-btn" data-provider-id="${escapeHtml(p.id)}" data-provider-title="${escapeHtml(p.title)}">
            ${escapeHtml(p.title)}${escapeHtml(loc)}
          </button>
        `;
      })
      .join('');
  } catch (err) {
    setCatalogMessage(catalogProvidersStatus, 'Network error while loading print providers.', true);
  }
}

function renderCatalogVariants() {
  if (!loadedVariantsData) return;
  const { colors, sizes, variants } = loadedVariantsData;

  catalogColorsRow.innerHTML = [
    `<button type="button" class="catalog-pill-btn ${selectedColorFilter === null ? 'active' : ''}" data-color-filter="">All Colors (${colors.length})</button>`,
    ...colors.map((c) => {
      const swatch = c.hex ? `<span class="catalog-swatch" style="background:${escapeHtml(c.hex)};"></span>` : '';
      const active = selectedColorFilter === c.title ? 'active' : '';
      return `<button type="button" class="catalog-pill-btn ${active}" data-color-filter="${escapeHtml(c.title)}">${swatch}${escapeHtml(c.title)}</button>`;
    }),
  ].join('');

  catalogSizesRow.innerHTML = sizes.length
    ? `<span style="font-size:0.78rem; color:var(--text-muted); align-self:center; font-weight:600;">Sizes: ${sizes.map((s) => escapeHtml(s.title)).join(', ')}</span>`
    : '';

  const filtered = selectedColorFilter
    ? variants.filter((v) => v.color === selectedColorFilter)
    : variants;

  catalogVariantsList.innerHTML = filtered
    .slice(0, 80)
    .map((v) => {
      const areas = (v.placeholders || [])
        .map((ph) => `${escapeHtml(ph.position)} (${ph.width}×${ph.height}px)`)
        .join(', ');
      return `
        <div class="catalog-variant-item">
          <strong style="color:var(--text-main);">${escapeHtml(v.title)}</strong>
          <div style="color:var(--text-muted); font-size:0.75rem; margin-top:3px;">Variant ID: ${escapeHtml(v.id)}</div>
          ${areas ? `<div style="color:var(--text-muted); font-size:0.74rem; margin-top:3px;">Print areas: ${areas}</div>` : ''}
        </div>
      `;
    })
    .join('');
}

async function fetchProviderVariants(blueprintId, providerId, providerTitle) {
  activeProviderId = providerId;
  selectedColorFilter = null;
  catalogVariantsBox.style.display = 'block';
  catalogVariantsTitle.textContent = `Variants — ${providerTitle}`;
  setCatalogMessage(catalogVariantsStatus, 'Loading colors, sizes, and print areas...');
  catalogColorsRow.innerHTML = '';
  catalogSizesRow.innerHTML = '';
  catalogVariantsList.innerHTML = '';

  try {
    const res = await authFetch(
      `/api/printify/blueprints/${encodeURIComponent(blueprintId)}/providers/${encodeURIComponent(providerId)}/variants`
    );
    const data = await res.json();
    if (!res.ok) {
      setCatalogMessage(catalogVariantsStatus, data.message || 'Could not load variants.', true);
      return;
    }

    loadedVariantsData = data;
    setCatalogMessage(
      catalogVariantsStatus,
      `${data.variants.length} variant(s) across ${data.colors.length} color(s) and ${data.sizes.length} size(s).`
    );
    renderCatalogVariants();
  } catch (err) {
    setCatalogMessage(catalogVariantsStatus, 'Network error while loading variants.', true);
  }
}

if (loadCatalogBtn) {
  loadCatalogBtn.addEventListener('click', () => {
    fetchCatalogBlueprints(catalogSearchInput ? catalogSearchInput.value.trim() : '');
  });
}

if (catalogSearchBtn) {
  catalogSearchBtn.addEventListener('click', () => {
    fetchCatalogBlueprints(catalogSearchInput ? catalogSearchInput.value.trim() : '');
  });
}

if (catalogSearchInput) {
  catalogSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      fetchCatalogBlueprints(catalogSearchInput.value.trim());
    }
  });
}

if (catalogBlueprintsGrid) {
  catalogBlueprintsGrid.addEventListener('click', (e) => {
    const btn = e.target.closest('.catalog-bp-card');
    if (!btn) return;
    catalogBlueprintsGrid.querySelectorAll('.catalog-bp-card').forEach((el) => el.classList.remove('active'));
    btn.classList.add('active');
    fetchBlueprintProviders(btn.dataset.blueprintId, btn.dataset.blueprintTitle);
  });
}

if (catalogProvidersRow) {
  catalogProvidersRow.addEventListener('click', (e) => {
    const btn = e.target.closest('.catalog-pill-btn');
    if (!btn || !activeBlueprintId) return;
    catalogProvidersRow.querySelectorAll('.catalog-pill-btn').forEach((el) => el.classList.remove('active'));
    btn.classList.add('active');
    fetchProviderVariants(activeBlueprintId, btn.dataset.providerId, btn.dataset.providerTitle);
  });
}

if (catalogColorsRow) {
  catalogColorsRow.addEventListener('click', (e) => {
    const btn = e.target.closest('.catalog-pill-btn');
    if (!btn) return;
    const val = btn.dataset.colorFilter;
    selectedColorFilter = val ? val : null;
    renderCatalogVariants();
  });
}

