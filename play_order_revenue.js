'use strict';

const crypto = require('crypto');

const orderKey = (id) => crypto.createHash('sha256').update(id).digest('hex');
const validOrderId = (id) => typeof id === 'string' && /^GPA\.[0-9-]+(?:\.\.[0-9]+)?$/.test(id);

// Google Money uses whole units and nanos. Keep currencies separate and store
// integer minor units so dashboard totals never mix currencies or floats.
function moneyMinor(money) {
  if (!money || !/^[A-Z]{3}$/.test(money.currencyCode || '')) return null;
  if (!/^-?\d+$/.test(String(money.units ?? '0')) || !Number.isInteger(money.nanos ?? 0)) return null;
  const nanos = money.nanos ?? 0;
  if (nanos < 0 || nanos >= 1e9) return null;
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency: money.currencyCode })
    .resolvedOptions().maximumFractionDigits;
  const scaled = BigInt(money.units ?? 0) * 1000000000n + BigInt(nanos);
  if (scaled < 0n) return null;
  const divisor = 10n ** BigInt(9 - digits);
  const minor = Number((scaled + divisor / 2n) / divisor);
  return Number.isSafeInteger(minor) ? { currency: money.currencyCode, minor, digits } : null;
}

function orderRecord(order, { id, token, uid, products, test = false }) {
  if (test || !validOrderId(id) || order?.orderId !== id || order.purchaseToken !== token ||
      !order.lineItems?.some((line) => products.has(line.productId) && line.subscriptionDetails)) return null;
  if (!['PROCESSED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(order.state)) return null;
  const amount = moneyMinor(order.total);
  const created = Date.parse(order.createTime);
  if (!amount || amount.minor <= 0 || !Number.isFinite(created)) return null;
  return {
    uid, orderId: id, currency: amount.currency, amountMinor: amount.minor,
    minorDigits: amount.digits, createdAt: new Date(created), state: order.state,
    source: 'google_play', updatedAt: new Date(),
  };
}

// Play appends ..N to renewal order IDs. Only a verified, paid initial order
// should produce a new-subscription alert.
function isInitialPaidOrder(record) {
  return record?.source === 'google_play' && record.state === 'PROCESSED' &&
    validOrderId(record.orderId) && !/\.\.\d+$/.test(record.orderId) && record.amountMinor > 0;
}

async function syncPlayOrder(db, request, { purchase, token, uid, products, refresh = false, dryRun = false, onOrder }) {
  if (purchase.testPurchase != null) return false;
  const ids = [...new Set((purchase.lineItems || []).filter((line) => products.has(line.productId))
    .map((line) => line.latestSuccessfulOrderId).filter(validOrderId))];
  for (const id of ids) {
    const ref = db.collection('playOrderRevenue').doc(orderKey(id));
    const existing = await ref.get();
    if (existing.exists && !refresh) {
      if (onOrder && !dryRun) await onOrder(existing.data());
      continue;
    }
    const order = await request('orders/' + encodeURIComponent(id));
    const record = orderRecord(order, { id, token, uid, products });
    if (record && !dryRun) {
      await ref.set(record);
      if (onOrder) await onOrder(record);
    }
  }
  return ids.length > 0;
}

module.exports = { moneyMinor, orderRecord, syncPlayOrder, orderKey, validOrderId, isInitialPaidOrder };
