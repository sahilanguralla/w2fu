let csrfToken = null;

export function clearAuthState() {
  csrfToken = null;
}

export function setCsrfToken(token) {
  csrfToken = typeof token === 'string' && token.length > 0 ? token : null;
}

async function request(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});

  if (method === 'POST' && csrfToken) {
    headers.set('X-CSRF-Token', csrfToken);
  }

  const response = await fetch(url, {
    ...options,
    method,
    headers,
    credentials: 'same-origin',
  });

  const contentType = response.headers.get('content-type') || '';
  let data = null;
  if (contentType.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const message =
      (data && typeof data.error === 'string' && data.error) ||
      `Request failed (${response.status})`;
    const err = new Error(message);
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data;
}

export async function fetchMe() {
  try {
    const data = await request('/api/auth/me');
    if (data && typeof data.csrf_token === 'string') {
      setCsrfToken(data.csrf_token);
    }
    return data ? { username: data.username } : null;
  } catch (err) {
    if (err.status === 401) {
      clearAuthState();
      return null;
    }
    throw err;
  }
}

export async function login(username, password) {
  const data = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  setCsrfToken(data?.csrf_token || null);
  return { username: data?.username || username };
}

export async function logout() {
  try {
    await request('/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  } catch {
    // Proceed to clear local memory state and reload even if session already expired.
  } finally {
    clearAuthState();
    window.location.href = '/';
  }
}

export async function fetchNextcloudConfig({ check = false } = {}) {
  const query = check ? '?check=1' : '';
  return request(`/api/config/nextcloud${query}`);
}

export async function triggerSync() {
  return request('/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

export async function listDocuments({ taxYear = null, includeArchived = true } = {}) {
  const params = new URLSearchParams();
  if (taxYear !== null && taxYear !== undefined && taxYear !== 'all' && taxYear !== 'unassigned') {
    params.set('tax_year', String(taxYear));
  }
  if (includeArchived) {
    params.set('include_archived', '1');
  }
  const qs = params.toString();
  return request(`/api/documents${qs ? `?${qs}` : ''}`);
}

export async function getDocument(docId, { reveal = false } = {}) {
  const qs = reveal ? '?reveal=1' : '';
  return request(`/api/documents/${encodeURIComponent(docId)}${qs}`);
}

export async function reextractDocument(docId) {
  return request(`/api/documents/${encodeURIComponent(docId)}/reextract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

export async function updateDocumentTaxYear(docId, taxYear) {
  return request(`/api/documents/${encodeURIComponent(docId)}/tax-year`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tax_year: taxYear }),
  });
}

export async function uploadDocument(file, taxYear) {
  const formData = new FormData();
  formData.append('tax_year', String(taxYear));
  formData.append('file', file);
  return request('/api/documents/upload', {
    method: 'POST',
    body: formData,
  });
}

export function getDocumentDownloadUrl(docId) {
  return `/api/documents/${encodeURIComponent(docId)}/download`;
}

function postJson(url, body = {}) {
  return request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function parseDocument(docId, { use_llm = false } = {}) {
  return postJson(`/api/documents/${encodeURIComponent(docId)}/parse`, { use_llm });
}

export async function parseAllDocuments({ tax_year, force = false, use_llm = false } = {}) {
  const payload = { force, use_llm };
  if (tax_year !== undefined && tax_year !== null && tax_year !== '') {
    payload.tax_year = Number(tax_year);
  }
  return postJson('/api/documents/parse-all', payload);
}

export async function getDocumentLineItems(docId, { reveal = false } = {}) {
  const suffix = reveal ? '?reveal=1' : '';
  return request(`/api/documents/${encodeURIComponent(docId)}/line-items${suffix}`);
}

export async function overrideLineItem(itemId, payload) {
  return postJson(`/api/line-items/${encodeURIComponent(itemId)}/override`, payload);
}

export async function confirmLineItem(itemId) {
  return postJson(`/api/line-items/${encodeURIComponent(itemId)}/confirm`, {});
}

export async function getLineItemProvenance(itemId, { reveal = false } = {}) {
  const suffix = reveal ? '?reveal=1' : '';
  return request(`/api/line-items/${encodeURIComponent(itemId)}/provenance${suffix}`);
}

export async function listAccounts() {
  return request('/api/accounts');
}

export async function createAccount(payload) {
  return postJson('/api/accounts', payload);
}

export async function updateAccount(accountId, payload) {
  return postJson(`/api/accounts/${encodeURIComponent(accountId)}/update`, payload);
}

export async function listLabelMappings() {
  return request('/api/label-mappings');
}

export async function saveLabelMapping(payload) {
  return postJson('/api/label-mappings', payload);
}

export async function previewAutoFiling(docIds = null) {
  const payload = Array.isArray(docIds) ? { doc_ids: docIds } : {};
  return postJson('/api/auto-filing/preview', payload);
}

export async function applyAutoFiling(docIds = null) {
  const payload = Array.isArray(docIds) ? { doc_ids: docIds } : {};
  return postJson('/api/auto-filing/apply', payload);
}

export async function getAutoFilingHistory() {
  return request('/api/auto-filing/history');
}

export async function undoAutoFiling(moveId) {
  return postJson(`/api/auto-filing/${encodeURIComponent(moveId)}/undo`, {});
}

export async function getTaxSummary(
  taxYear,
  { scenario_price_cents, schedule_ai, rsu_fed_rate, include_projected_rsus } = {},
) {
  const qs = new URLSearchParams();
  if (
    scenario_price_cents !== undefined &&
    scenario_price_cents !== null &&
    scenario_price_cents !== ''
  ) {
    qs.set('scenario_price_cents', String(scenario_price_cents));
  }
  if (schedule_ai !== undefined) {
    qs.set('schedule_ai', schedule_ai ? '1' : '0');
  }
  if (rsu_fed_rate !== undefined && rsu_fed_rate !== null && rsu_fed_rate !== '') {
    qs.set('rsu_fed_rate', String(rsu_fed_rate));
  }
  if (include_projected_rsus !== undefined) {
    qs.set('include_projected_rsus', include_projected_rsus ? '1' : '0');
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request(`/api/tax/${encodeURIComponent(taxYear)}/summary${suffix}`);
}

export async function getTaxWaterfall(taxYear) {
  return request(`/api/tax/${encodeURIComponent(taxYear)}/waterfall`);
}

export async function getTaxConfig(taxYear) {
  return request(`/api/tax-configs/${encodeURIComponent(taxYear)}`);
}

export async function saveTaxConfig(taxYear, payload) {
  return postJson(`/api/tax-configs/${encodeURIComponent(taxYear)}`, payload);
}

export async function getPriorYearReturn(taxYear) {
  return request(`/api/prior-year/${encodeURIComponent(taxYear)}`);
}

export async function savePriorYearReturn(taxYear, payload) {
  return postJson(`/api/prior-year/${encodeURIComponent(taxYear)}`, payload);
}

export async function listEstimatedPayments(taxYear) {
  return request(`/api/estimated-payments/${encodeURIComponent(taxYear)}`);
}

export async function addEstimatedPayment(payload) {
  return postJson('/api/estimated-payments', payload);
}

export async function deleteEstimatedPayment(paymentId) {
  return postJson(`/api/estimated-payments/${encodeURIComponent(paymentId)}/delete`, {});
}

export async function listRsuGrants() {
  return request('/api/rsu/grants');
}

export async function createRsuGrant(payload) {
  return postJson('/api/rsu/grants', payload);
}

export async function updateRsuGrant(grantId, payload) {
  return postJson(`/api/rsu/grants/${encodeURIComponent(grantId)}/update`, payload);
}

export async function addRsuVest(grantId, payload) {
  return postJson(`/api/rsu/grants/${encodeURIComponent(grantId)}/vests`, payload);
}

export async function updateRsuVest(vestId, payload) {
  return postJson(`/api/rsu/vests/${encodeURIComponent(vestId)}/update`, payload);
}

export async function deleteRsuVest(vestId) {
  return postJson(`/api/rsu/vests/${encodeURIComponent(vestId)}/delete`, {});
}

export async function runWithholdingPlan(payload) {
  return postJson('/api/withholding/plan', payload);
}

export async function getHouseholdSettings() {
  return request('/api/settings/household');
}

export async function updateHouseholdSettings(payload) {
  return postJson('/api/settings/household', payload);
}
