import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  computeConversionRate,
  isAdminUserId,
  parseAdminIds,
  sanitizeBroadcastText
} from '../lib/admin-helpers.js';
import { SCHEMA_PROBE_SQL, SCHEMA_STATEMENTS } from '../lib/db/schema-sql.js';
import { mergeDiaryPayloads, sanitizeDiaryPayload } from '../lib/diary.js';
import {
  DAY_MS,
  STARS_PLANS,
  buildPaymentPayload,
  computeDiscountedStars,
  evaluatePromoEligibility,
  formatSubscriptionForClient,
  normalizeAllowedPlans,
  normalizePromoCode,
  parsePaymentPayload,
  resolvePlanFromPayment
} from '../lib/subscription-helpers.js';
import { getTelegramUserFromInitData, safeEqualStrings } from '../lib/telegram.js';

function signTelegramInitData(fields, botToken) {
  const params = new URLSearchParams(fields);
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

test('telegram initData verification accepts valid, rejects tampered and expired', () => {
  const prevToken = process.env.BOT_TOKEN;
  process.env.BOT_TOKEN = '123456:TEST_BOT_TOKEN';

  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const valid = signTelegramInitData(
      {
        auth_date: String(nowSec - 30),
        query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
        user: JSON.stringify({
          id: 987654321,
          username: 'tester_user',
          first_name: 'Ivan',
          last_name: 'Petrov',
          language_code: 'ru'
        })
      },
      process.env.BOT_TOKEN
    );

    const user = getTelegramUserFromInitData(valid);
    assert.deepEqual(user, {
      id: '987654321',
      username: 'tester_user',
      firstName: 'Ivan',
      lastName: 'Petrov',
      languageCode: 'ru'
    });

    const tampered = valid.replace('987654321', '111111111');
    assert.equal(getTelegramUserFromInitData(tampered), null);

    const expired = signTelegramInitData(
      {
        auth_date: String(nowSec - 60 * 60 * 25),
        user: JSON.stringify({ id: 987654321, language_code: 'en' })
      },
      process.env.BOT_TOKEN
    );
    assert.equal(getTelegramUserFromInitData(expired), null);

    const farFuture = signTelegramInitData(
      {
        auth_date: String(nowSec + 600),
        user: JSON.stringify({ id: 987654321, language_code: 'en' })
      },
      process.env.BOT_TOKEN
    );
    assert.equal(getTelegramUserFromInitData(farFuture), null);

    assert.equal(safeEqualStrings('abc', 'abc'), true);
    assert.equal(safeEqualStrings('abc', 'abd'), false);
    assert.equal(safeEqualStrings('abc', 'abcd'), false);
  } finally {
    if (prevToken === undefined) delete process.env.BOT_TOKEN;
    else process.env.BOT_TOKEN = prevToken;
  }
});

test('subscription helper resolves valid plans and blocks prototype/amount mismatches', () => {
  const plan1m = resolvePlanFromPayment('plan:1m:tg_123:1700000000', 50);
  assert.equal(plan1m?.id, '1m');
  assert.equal(plan1m?.days, 30);

  assert.equal(resolvePlanFromPayment('plan:1m:tg_123:1700000000', 250), null);
  assert.equal(resolvePlanFromPayment('plan:toString:tg_123:1', 50), null);
  assert.equal(resolvePlanFromPayment('plan:__proto__:tg_123:1', 50), null);

  const legacy6m = resolvePlanFromPayment('legacy_static_invoice', 250);
  assert.equal(legacy6m?.id, '6m');

  const nowMs = 1_700_000_000_000;
  const active = formatSubscriptionForClient(
    {
      planId: '6m',
      trialClaimed: true,
      trialClaimedAt: new Date(nowMs - DAY_MS),
      startedAt: new Date(nowMs - DAY_MS),
      expiresAt: new Date(nowMs + 10 * DAY_MS)
    },
    nowMs
  );
  assert.equal(active.active, true);
  assert.equal(active.planId, '6m');
  assert.equal(active.trialClaimed, true);

  const expired = formatSubscriptionForClient(
    {
      planId: '6m',
      trialClaimed: true,
      expiresAt: new Date(nowMs - 1000)
    },
    nowMs
  );
  assert.equal(expired.active, false);
  assert.equal(expired.planId, null);
  assert.equal(expired.trialClaimed, true);
});

test('diary sanitization & merge preserves tombstones, timestamps, and English-only customs', () => {
  const clean = sanitizeDiaryPayload({
    lang: 'en',
    langUpdatedAtMs: 500,
    tzId: 'Europe/London',
    tzOffsetMinutes: 0,
    tzUpdatedAtMs: 600,
    entries: [
      {
        id: 'e_1',
        category: 'custom_1',
        severity: 7,
        duration: '1_5m',
        tags: ['t1'],
        notes: { ru: 'Test', en: 'Test' },
        timestampMs: 1000,
        updatedAtMs: 1000
      }
    ],
    customCategories: {
      custom_1: {
        icon: '<script>⚡',
        customPhoto: 'javascript:alert(1)',
        customName: { ru: '', en: 'Fever' },
        customSub: { ru: '', en: 'High temp' },
        tags: [{ id: 'ctag_1', ru: '', en: 'Chills', updatedAtMs: 700 }],
        updatedAtMs: 700
      }
    },
    customDurations: [{ id: 'cdur_1', ru: '', en: '45 min', updatedAtMs: 700 }]
  });

  assert.ok(clean);
  assert.equal(clean.customCategories.custom_1.icon, 'script⚡');
  assert.equal(clean.customCategories.custom_1.customPhoto, null);
  assert.equal(clean.customCategories.custom_1.customName.ru, 'Fever');
  assert.equal(clean.customCategories.custom_1.tags[0].ru, 'Chills');
  assert.equal(clean.customDurations[0].ru, '45 min');

  const existing = sanitizeDiaryPayload({
    lang: 'en',
    langUpdatedAtMs: 2000,
    tzId: 'Europe/London',
    tzOffsetMinutes: 0,
    tzUpdatedAtMs: 2000,
    entries: [
      { id: 'e_keep', category: 'migraine', severity: 4, timestampMs: 1000, updatedAtMs: 1000 },
      { id: 'e_del', category: 'custom_old', severity: 8, timestampMs: 1100, updatedAtMs: 1100 }
    ],
    customCategories: {
      custom_old: { icon: '🩺', customName: { ru: 'Old', en: 'Old' }, updatedAtMs: 1000 }
    },
    customTagsByCat: {
      migraine: [{ id: 'ctag_old', ru: 'OldTag', en: 'OldTag', updatedAtMs: 1000 }]
    },
    customDurations: [{ id: 'cdur_old', ru: '20m', en: '20m', updatedAtMs: 1000 }],
    pdfOptions: { sortMode: 'time', updatedAtMs: 2000 }
  });

  const incomingFromNewDevice = sanitizeDiaryPayload({
    lang: 'ru',
    langUpdatedAtMs: 0,
    tzOffsetMinutes: 180,
    tzUpdatedAtMs: 0,
    entries: [{ id: 'e_new', category: 'migraine', severity: 6, timestampMs: 3000, updatedAtMs: 3000 }],
    deletedCustomCategoryIds: ['custom_old'],
    deletedCustomTagIds: ['ctag_old'],
    deletedCustomDurationIds: ['cdur_old'],
    deletedEntryIds: ['e_del'],
    pdfOptions: { sortMode: 'category', updatedAtMs: 0 }
  });

  const merged = mergeDiaryPayloads(existing, incomingFromNewDevice);
  assert.equal(merged.lang, 'en');
  assert.equal(merged.tzId, 'Europe/London');
  assert.equal(merged.pdfOptions.sortMode, 'time');
  assert.equal(merged.customCategories.custom_old, undefined);
  assert.equal(merged.customTagsByCat.migraine, undefined);
  assert.equal(merged.customDurations.length, 0);
  assert.deepEqual(
    merged.entries.map((e) => e.id),
    ['e_new', 'e_keep']
  );
});

test('index.html inline script parses cleanly, runs without syntax/init errors, and matches backend sync/security rules', async () => {
  const htmlPath = path.resolve(process.cwd(), 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');

  const scriptMatches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  const inlineScripts = scriptMatches.filter((m) => !/\bsrc\s*=/i.test(m[1]));
  assert.equal(inlineScripts.length, 1, 'Expected exactly one inline <script> in index.html');

  const inlineCode = inlineScripts[0][2];
  new vm.Script(inlineCode, { filename: 'index.html' });

  assert.equal(html.includes('TELEGRAM_STARS_INVOICE_LINKS'), false);
  assert.equal(html.includes('lucide@latest'), false);
  assert.equal(html.includes('hover:bg-slate-750'), false);
  assert.equal(html.includes('/api/trial'), true);
  assert.equal(html.includes('/api/create-invoice'), true);
  assert.equal(html.includes('/api/sync'), true);
  assert.equal(html.includes('/api/send-pdf'), true);
  assert.equal(html.includes('/api/promo'), true);
  assert.equal(html.includes('/api/admin'), true);
  assert.equal(html.includes('не является медицинским прибором'), true);
  assert.equal(html.includes('Not a medical device'), true);

  // Execute the inline script in a lightweight mock browser context to test client logic directly
  const storageMap = new Map();
  const mockEl = () => ({
    textContent: '',
    innerHTML: '',
    value: '',
    placeholder: '',
    className: '',
    disabled: false,
    checked: false,
    dataset: {},
    classList: {
      _set: new Set(['hidden']),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (this._set.has(c)) { this._set.delete(c); return false; }
          this._set.add(c); return true;
        }
        if (force) { this._set.add(c); return true; }
        this._set.delete(c); return false;
      },
      contains(c) { return this._set.has(c); }
    },
    style: {},
    get firstElementChild() { return this; },
    appendChild() {},
    addEventListener() {},
    setAttribute() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    contains() { return false; },
    focus() {}
  });
  const elements = new Map();
  const context = {
    console,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
    Intl,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    navigator: { userAgent: 'node-test', language: 'en-US' },
    screen: { width: 390, height: 844 },
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k)
    },
    document: {
      visibilityState: 'visible',
      activeElement: null,
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, mockEl());
        return elements.get(id);
      },
      createElement: () => mockEl(),
      addEventListener: () => {}
    },
    window: {
      Telegram: { WebApp: { initData: '', initDataUnsafe: {} } },
      confirm: () => true
    },
    fetch: async () => ({ ok: false, status: 500, json: async () => ({}) })
  };
  context.window.window = context.window;
  vm.createContext(context);
  vm.runInContext(inlineCode, context, { filename: 'index.html' });

  // 1. Unique SVG IDs for asthma icon
  const svg1 = context.getAsthmaExhalingFaceSvg();
  const svg2 = context.getAsthmaExhalingFaceSvg();
  const id1 = svg1.match(/id="(asthmaFaceGrad_\d+)"/)?.[1];
  const id2 = svg2.match(/id="(asthmaFaceGrad_\d+)"/)?.[1];
  assert.ok(id1 && id2 && id1 !== id2, 'Expected unique SVG gradient IDs');

  // 2. XSS escaping in custom category icon & invalid customPhoto rejection
  const renderedIcon = vm.runInContext(`
    CATEGORIES.custom_xss = {
      icon: '<img src=x>',
      customPhoto: 'javascript:alert(1)',
      customName: { ru: 'Test', en: 'Test' },
      customSub: { ru: 'Sub', en: 'Sub' },
      tags: [],
      isCustom: true
    };
    renderCategoryIconHtml('custom_xss', 'grid');
  `, context);
  assert.equal(renderedIcon.includes('<img'), false);
  assert.equal(renderedIcon.includes('javascript:'), false);

  // 3. DST offset accuracy for Europe/London (winter = 0, summer = +60)
  assert.equal(context.getTimeZoneOffsetMinutesAt('Europe/London', Date.UTC(2026, 0, 15, 12, 0)), 0);
  assert.equal(context.getTimeZoneOffsetMinutesAt('Europe/London', Date.UTC(2026, 6, 15, 12, 0)), 60);

  // 4. Client canonical payload matches server sanitizeDiaryPayload structure with zero false diffs
  context.applyDiaryPayloadToState({
    lang: 'en',
    langUpdatedAtMs: 12345,
    tzId: 'Europe/London',
    tzOffsetMinutes: 0,
    tzUpdatedAtMs: 12345,
    entries: [
      { id: 'e_a', category: 'migraine', severity: 5, duration: '1_5m', tags: ['m_aura'], notes: { ru: '', en: '' }, timestampMs: 2000, updatedAtMs: 2000 },
      { id: 'e_b', category: 'migraine', severity: 8, duration: 'none', tags: [], notes: { ru: 'x', en: 'x' }, timestampMs: 1000, updatedAtMs: 1000 }
    ],
    deletedEntryIds: ['e_deleted'],
    deletedCustomCategoryIds: ['custom_gone'],
    deletedCustomTagIds: ['ctag_gone'],
    deletedCustomDurationIds: ['cdur_gone'],
    pdfOptions: { sortMode: 'time', updatedAtMs: 555 }
  });
  const clientPayload = JSON.parse(JSON.stringify(context.buildUserDataPayload()));
  const serverSanitized = sanitizeDiaryPayload(clientPayload);
  const clientCanonicalFromServer = JSON.parse(JSON.stringify(context.canonicalizeDiaryPayload(serverSanitized)));
  assert.deepEqual(clientCanonicalFromServer, clientPayload);

  // 5. No free client bypass outside Telegram
  await context.claimFreeTrial();
  assert.equal(context.isSubscriptionCurrentlyValid(), false);
  await context.confirmStarsPayment();
  assert.equal(context.isSubscriptionCurrentlyValid(), false);

  // 6. PDF preview settings panel starts collapsed on narrow mobile screens and expanded on desktop
  context.window.innerWidth = 360;
  context.openPdfPreviewModal();
  assert.equal(elements.get('pdf-settings-panel').classList.contains('hidden'), true);
  context.togglePdfSettingsPanel();
  assert.equal(elements.get('pdf-settings-panel').classList.contains('hidden'), false);
  context.window.innerWidth = 1024;
  context.openPdfPreviewModal();
  assert.equal(elements.get('pdf-settings-panel').classList.contains('hidden'), false);

  // 7. Admin header button hidden unless verified server isAdmin=true, and client discount math matches backend
  context.updateAdminButtonVisibility(false);
  assert.equal(elements.get('header-admin-btn').classList.contains('hidden'), true);
  context.updateAdminButtonVisibility(true);
  assert.equal(elements.get('header-admin-btn').classList.contains('hidden'), false);
  assert.equal(context.computeClientDiscountedStars(50, 20), 40);
  assert.equal(context.computeClientDiscountedStars(50, 100), 0);

  // 8. Lifetime subscription (3000 Stars) & plan-scoped promos on client
  context.applyServerSubscription({
    active: true,
    isLifetime: true,
    planId: 'lifetime',
    trialClaimed: false,
    startedAtMs: 1_700_000_000_000,
    expiresAtMs: null
  });
  assert.equal(context.isSubscriptionCurrentlyValid(), true);
  assert.equal(context.checkAndEnforceSubscriptionExpiry(), true);
  assert.equal(context.isPromoAllowedForPlan({ allowedPlans: ['1m', '6m'] }, '6m'), true);
  assert.equal(context.isPromoAllowedForPlan({ allowedPlans: ['1m', '6m'] }, 'lifetime'), false);
  assert.equal(context.isPromoAllowedForPlan({ allowedPlans: null }, 'lifetime'), true);
});

test('promo code validation, discount pricing, lifetime plan, and payment payload binding work securely', () => {
  assert.equal(STARS_PLANS.lifetime.stars, 3000);
  assert.equal(STARS_PLANS.lifetime.isLifetime, true);
  assert.equal(resolvePlanFromPayment('plan:lifetime:tg_1:2', 3000)?.id, 'lifetime');
  const lifeSub = formatSubscriptionForClient({
    isLifetime: true,
    planId: 'lifetime',
    trialClaimed: false,
    startedAt: new Date(1_700_000_000_000),
    expiresAt: null
  });
  assert.equal(lifeSub.active, true);
  assert.equal(lifeSub.isLifetime, true);
  assert.equal(lifeSub.expiresAtMs, null);

  assert.equal(normalizePromoCode(' spring_20 '), 'SPRING_20');
  assert.equal(normalizePromoCode('ab'), '');
  assert.equal(normalizePromoCode('<script>'), '');
  assert.deepEqual(normalizeAllowedPlans(['6m', '1m', 'bad']), ['1m', '6m']);
  assert.equal(normalizeAllowedPlans(['1m', '6m', '12m', 'lifetime']), null);
  assert.equal(normalizeAllowedPlans([]), null);

  assert.equal(computeDiscountedStars(50, 20), 40);
  assert.equal(computeDiscountedStars(50, 99), 1);
  assert.equal(computeDiscountedStars(250, 100), 0);
  assert.equal(computeDiscountedStars(3000, 30), 2100);

  const payload = buildPaymentPayload({ planId: '6m', userId: '6999149061', promoCode: 'spring20', ts: 1700000000 });
  assert.deepEqual(parsePaymentPayload(payload), { planId: '6m', promoCode: 'SPRING20' });

  // Discounted payment requires matching expectedDiscountPercent
  assert.equal(resolvePlanFromPayment(payload, 200, { expectedDiscountPercent: 20 })?.id, '6m');
  assert.equal(resolvePlanFromPayment(payload, 250, { expectedDiscountPercent: 20 }), null);
  assert.equal(resolvePlanFromPayment(payload, 200), null);

  const nowMs = 1_700_000_000_000;
  assert.equal(evaluatePromoEligibility(null).code, 'PROMO_NOT_FOUND');
  assert.equal(evaluatePromoEligibility({ code: 'X', isActive: false }).code, 'PROMO_INACTIVE');
  assert.equal(
    evaluatePromoEligibility({ code: 'X', isActive: true, expiresAt: new Date(nowMs - 1000) }, { nowMs }).code,
    'PROMO_EXPIRED'
  );
  assert.equal(
    evaluatePromoEligibility({ code: 'X', isActive: true, maxUses: 5, usedCount: 5 }, { nowMs }).code,
    'PROMO_EXHAUSTED'
  );
  assert.equal(
    evaluatePromoEligibility({ code: 'X', isActive: true, maxUses: 5, usedCount: 1 }, { alreadyRedeemed: true, nowMs }).code,
    'PROMO_ALREADY_USED'
  );
  assert.equal(
    evaluatePromoEligibility(
      { code: 'ONLY6M', discountPercent: 30, allowedPlans: ['1m', '6m'], isActive: true },
      { planId: '12m', nowMs }
    ).code,
    'PROMO_PLAN_MISMATCH'
  );
  assert.equal(
    evaluatePromoEligibility(
      { code: 'ONLY6M', discountPercent: 30, allowedPlans: ['1m', '6m'], isActive: true },
      { planId: 'lifetime', nowMs }
    ).code,
    'PROMO_PLAN_MISMATCH'
  );
  const ok = evaluatePromoEligibility(
    { code: 'SAVE20', discountPercent: 20, maxUses: 10, usedCount: 3, durationHours: 48, allowedPlans: ['1m', '6m'], expiresAt: new Date(nowMs + 3600000), isActive: true },
    { planId: '6m', nowMs }
  );
  assert.equal(ok.eligible, true);
  assert.equal(ok.promo.remainingUses, 7);
  assert.deepEqual(ok.promo.allowedPlans, ['1m', '6m']);
});

test('admin helpers & DB schema SQL cover admin allowlists, conversion math, and required tables', () => {
  const ids = parseAdminIds('6999149061, invalid_id; 123456');
  assert.deepEqual([...ids], ['6999149061', '123456']);
  assert.equal(isAdminUserId('6999149061', '6999149061, 123'), true);
  assert.equal(isAdminUserId('999', '6999149061, 123'), false);
  assert.equal(isAdminUserId('6999149061', ''), false);

  assert.equal(computeConversionRate(3, 12), 25);
  assert.equal(computeConversionRate(5, 0), 0);
  assert.equal(sanitizeBroadcastText('  Hello\r\nWorld\0  '), 'Hello\nWorld');

  const sqlAll = SCHEMA_STATEMENTS.join('\n');
  for (const tableName of [
    'symptom_diary_data',
    'user_subscriptions',
    'star_payments',
    'bot_users',
    'promo_codes',
    'promo_redemptions',
    'analytics_events'
  ]) {
    assert.equal(sqlAll.includes(tableName), true, `Missing table DDL for ${tableName}`);
  }
  assert.equal(sqlAll.includes('is_lifetime'), true);
  assert.equal(sqlAll.includes('allowed_plans'), true);
  assert.equal(SCHEMA_PROBE_SQL.includes('has_sub_lifetime'), true);
  assert.equal(SCHEMA_PROBE_SQL.includes('has_promo_plans'), true);
  assert.equal(SCHEMA_PROBE_SQL.includes('promo_redemptions'), true);
});
