import { randomBytes, randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { database, checkoutReady, secretKey, receiptHash, validReceipt, paystack, json, readBody, limitCheckout } from '../server/paystack.js';
import { checkoutInput, quoteItems, completeOrder, publicReceipt } from '../server/checkout.js';
import { quoteDelivery } from '../server/dreacot.js';

export function checkoutHandler({ getDatabase = database, ready = checkoutReady, provider = paystack, getSecret = secretKey, rateLimit = limitCheckout, quoteProvider = quoteDelivery } = {}) {
 return async function handler(request, response) {
  if (request.method === 'GET') return json(response, 200, { enabled: ready() });
  if (request.method !== 'POST') return json(response, 405, { error: 'Method not allowed.' });
  try {
    if (!ready()) return json(response, 503, { error: 'Online payment is being set up. Please send a purchase request on WhatsApp.' });
    const raw = await readBody(request);
    let body; try { body = JSON.parse(raw.toString()); } catch { return json(response, 400, { error: 'Invalid request.' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(response, 400, { error: 'Invalid request.' });
    const db = getDatabase();
    if (body.action === 'verify') {
      if (!/^ct-[a-f0-9-]{36}$/.test(body.reference ?? '')) return json(response, 400, { error: 'Invalid payment reference.' });
      const orderRef = db.collection('paymentOrders').doc(body.reference);
      const snapshot = await orderRef.get();
      if (!snapshot.exists || !validReceipt(body.token, snapshot.data().receiptHash)) return json(response, 403, { error: 'This receipt could not be accessed.' });
      let order = snapshot.data();
      if (!['paid', 'paid_needs_review'].includes(order.status)) {
        const payment = await provider(`/transaction/verify/${encodeURIComponent(body.reference)}`);
        if (payment.status !== 'success') return json(response, 200, { ...publicReceipt(order), status: payment.status === 'failed' || payment.status === 'abandoned' ? 'unpaid' : 'pending' });
        order = await completeOrder(db, body.reference, payment, getSecret().startsWith('sk_test_') ? 'test' : 'live');
      }
      return json(response, 200, publicReceipt(order));
    }
    if (!['initialize', 'quote'].includes(body.action)) return json(response, 400, { error: 'Invalid checkout action.' });
    const input = checkoutInput(body);
    if (input.fulfillment === 'delivery' && !/^lagos(?: state)?$/i.test(input.customer.state)) return json(response, 400, { error: 'Delivery outside Lagos is arranged through WhatsApp. Contact CodeTech to place this order.' });
    await rateLimit(db, String(request.headers['x-vercel-forwarded-for'] || request.headers['x-forwarded-for'] || request.socket?.remoteAddress || 'unknown').split(',')[0]);
    if (body.action === 'quote') {
      if (input.fulfillment !== 'delivery' || !/^lagos(?: state)?$/i.test(input.customer.state)) return json(response, 400, { error: 'Online delivery quotes are currently available for Lagos addresses. Other locations can be arranged separately.' });
      const quote = await quoteProvider({ customer: input.customer });
      const quoteId = randomUUID();
      await db.collection('deliveryQuotes').doc(quoteId).create({ customer: input.customer, fareCode: quote.fareCode, deliveryFee: quote.deliveryFee, status: 'available', createdAt: FieldValue.serverTimestamp(), expiresAt: new Date(Date.now() + 20 * 60 * 1000) });
      return json(response, 200, { quoteId, deliveryFee: quote.deliveryFee, expiresInSeconds: 1200 });
    }
    const isQuotedDelivery = input.fulfillment === 'delivery' && /^lagos(?: state)?$/i.test(input.customer.state);
    if (input.fulfillment === 'delivery' && !isQuotedDelivery && body.deliveryFeeAcknowledged !== true) return json(response, 400, { error: 'Confirm that delivery will be arranged and paid separately.' });
    const products = new Map();
    for (const id of new Set(input.items.map(item => item.productId))) {
      const snapshot = await db.collection('products').doc(id).get(); products.set(id, snapshot.exists ? snapshot.data() : null);
    }
    const { lines, amount: itemsAmount } = quoteItems(input.items, products);
    let deliveryQuote = null;
    if (isQuotedDelivery) {
      if (typeof body.deliveryQuoteId !== 'string' || !/^[a-f0-9-]{36}$/i.test(body.deliveryQuoteId)) return json(response, 400, { error: 'Get a fresh delivery quote before paying.' });
      const quoteRef = db.collection('deliveryQuotes').doc(body.deliveryQuoteId);
      await db.runTransaction(async transaction => {
        const snapshot = await transaction.get(quoteRef);
        if (!snapshot.exists) throw Object.assign(new Error('Delivery quote expired. Request a new quote.'), { status: 409 });
        const quote = snapshot.data();
        const expiresAt = quote.expiresAt?.toDate?.() ?? new Date(quote.expiresAt);
        if (quote.status !== 'available' || !Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) throw Object.assign(new Error('Delivery quote expired or already used. Request a new quote.'), { status: 409 });
        if (['name', 'email', 'phone', 'address', 'city', 'state'].some(field => quote.customer?.[field] !== input.customer[field])) throw Object.assign(new Error('Your delivery details changed. Request a fresh quote.'), { status: 409 });
        const quotedFeeKobo = Math.round(Number(quote.deliveryFee) * 100);
        if (!Number.isSafeInteger(quotedFeeKobo) || quotedFeeKobo < 0 || body.expectedAmount !== itemsAmount + quotedFeeKobo) throw Object.assign(new Error('Your order total changed. Review the items and delivery fee before paying.'), { status: 409 });
        transaction.update(quoteRef, { status: 'used', usedAt: FieldValue.serverTimestamp() });
        deliveryQuote = quote;
      });
    }
    const deliveryFee = deliveryQuote ? Math.round(Number(deliveryQuote.deliveryFee) * 100) / 100 : 0;
    const deliveryFeeKobo = Math.round(deliveryFee * 100);
    if (!Number.isSafeInteger(deliveryFeeKobo) || deliveryFeeKobo < 0) return json(response, 409, { error: 'The delivery quote is invalid. Request a fresh quote.' });
    const amount = itemsAmount + deliveryFeeKobo;
    if (body.expectedAmount !== amount) return json(response, 409, { error: 'Your order total changed. Review the items and delivery fee before paying.' });
    const reference = `ct-${randomUUID()}`, token = randomBytes(32).toString('hex');
    const orderRef = db.collection('paymentOrders').doc(reference);
    await orderRef.create({ reference, customer: input.customer, fulfillment: input.fulfillment, items: lines, itemsAmount, amount, currency: 'NGN', status: 'pending', receiptHash: receiptHash(token), deliveryFee, deliveryFeeSeparate: input.fulfillment === 'delivery' && !deliveryQuote, ...(deliveryQuote ? { fareCode: deliveryQuote.fareCode } : {}), courier: input.fulfillment === 'delivery' ? 'Dreacot Delivery' : '', createdAt: FieldValue.serverTimestamp() });
    const callback = new URL('/cart', process.env.CHECKOUT_ORIGIN || 'https://www.codetechgadgets.online');
    callback.searchParams.set('payment_reference', reference); callback.searchParams.set('payment_token', token);
    const payment = await provider('/transaction/initialize', { email: input.customer.email, amount: String(amount), currency: 'NGN', reference, callback_url: callback.toString(), metadata: JSON.stringify({ store: 'codetech', order_reference: reference }) });
    const url = new URL(payment.authorization_url);
    if (url.protocol !== 'https:' || url.hostname !== 'checkout.paystack.com') throw new Error('Unexpected payment link.');
    await orderRef.update({ authorizationUrl: url.toString(), updatedAt: FieldValue.serverTimestamp() });
    return json(response, 200, { authorizationUrl: url.toString(), reference, token });
  } catch (error) {
    return json(response, error.status || 503, { error: error.status ? error.message : 'Payment could not be completed. Try again or contact CodeTech with your payment reference.' });
  }
 };
}
export default checkoutHandler();
