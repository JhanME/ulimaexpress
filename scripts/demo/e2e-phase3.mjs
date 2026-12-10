// Recorrido E2E en vivo de Fase 3 (vía API Gateway):
// catálogo -> carrito (una cafetería) -> cotización de servidor -> checkout idempotente ->
// pago (pasarela falsa determinista) + webhook firmado idempotente -> OTP real visible solo al
// comprador -> cocina -> order.ready_for_delivery -> oferta en delivery-service -> aceptación ->
// confirmación con OTP validado por REST en order-service -> delivery.delivered -> COMPLETADO.
// Uso: node scripts/demo/e2e-phase3.mjs   (requiere docker compose up)
import crypto from 'node:crypto';
import { check, finish, http, login, psql, psqlRows, section, setCourierLocation, sleep } from './lib.mjs';

const PASS = 'Demo1234!';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'dev-payment-webhook-secret-change-me';
const RUN = Date.now().toString(36);

async function waitFor(label, fn, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(500);
  }
  throw new Error(`Timeout esperando: ${label}`);
}

const [buyer, staff, c1, c2] = await Promise.all([
  login('carlos@aloe.ulima.edu.pe', PASS),
  login('encargado@ulima.edu.pe', PASS),
  login('alex@aloe.ulima.edu.pe', PASS),
  login('lucia@aloe.ulima.edu.pe', PASS),
]);
const B = { token: buyer.accessToken };
const S = { token: staff.accessToken };

section('Catálogo (catalog-service)');
const cafs = await http('GET', '/cafeterias', B);
check('GET /api/v1/cafeterias 200', cafs.status === 200, cafs.body.items?.map((c) => `${c.id}:${c.isOpenNow ? 'abierta' : 'cerrada'}`));
const cat = await http('GET', '/cafeterias/caf-central/products', B);
check('catálogo agrupado por categorías', cat.status === 200 && cat.body.categories.length >= 2, cat.body.categories?.map((c) => c.name));
const prd = await http('GET', '/products/prd-cafe-americano', B);
check('detalle de producto con precio en céntimos', prd.body.price?.amountCents > 0, prd.body.price);
const originalPrice = prd.body.price.amountCents;

// Estado reproducible: el encargado deja disponibles los productos que usa la demo.
for (const id of ['prd-cafe-americano', 'prd-triple']) {
  await http('PATCH', `/products/${id}/availability`, { ...S, body: { availability: 'DISPONIBLE' } });
}

section('Carrito de una sola cafetería y cotización de servidor (order-service)');
await http('DELETE', '/cart', B);
check('agregar 2 x Cafe americano', (await http('POST', '/cart/items', { ...B, body: { productId: 'prd-cafe-americano', quantity: 2 } })).status === 200);
check('agregar 1 x Sandwich triple', (await http('POST', '/cart/items', { ...B, body: { productId: 'prd-triple', quantity: 1, notes: 'Sin tomate' } })).status === 200);
const otherCaf = await http('POST', '/cart/items', { ...B, body: { productId: 'prd-alfajor', quantity: 1 } });
check('producto de otra cafetería -> 409 CART_DIFFERENT_CAFETERIA', otherCaf.status === 409 && otherCaf.body.code === 'CART_DIFFERENT_CAFETERIA');
const soldOut = await http('POST', '/cart/items', { ...B, body: { productId: 'prd-empanada-agotada', quantity: 1 } });
check('producto NO_DISPONIBLE -> 409 PRODUCT_UNAVAILABLE', soldOut.status === 409 && soldOut.body.code === 'PRODUCT_UNAVAILABLE');
const points = await http('GET', '/delivery-points', B);
check('puntos de entrega autorizados', points.body.total >= 1, points.body.items.map((p) => p.id));
const quote = await http('GET', '/cart?deliveryMode=DELIVERY&dropoffPointId=pt-pabellon-v', B);
const bd = quote.body.breakdown;
console.log(`  cotización: subtotal ${bd.subtotal.amount} + delivery ${bd.deliveryFee.amount} + servicio ${bd.serviceFee.amount} = ${bd.total.amount} PEN (${quote.body.distanceMeters} m)`);
check('total = subtotal + delivery + servicio (céntimos)', bd.total.amountCents === bd.subtotal.amountCents + bd.deliveryFee.amountCents + bd.serviceFee.amountCents);

section('Checkout idempotente (PENDIENTE_PAGO, 7 min)');
const key = `e2e-checkout-${RUN}`;
const co = await http('POST', '/orders/checkout', { ...B, headers: { 'Idempotency-Key': key }, body: { deliveryMode: 'DELIVERY', dropoffPointId: 'pt-pabellon-v', dropoffReference: 'Aula V-305' } });
check('checkout -> 201 PENDIENTE_PAGO', co.status === 201 && co.body.status === 'PENDIENTE_PAGO', co.body.id);
const orderId = co.body.id;
const coAgain = await http('POST', '/orders/checkout', { ...B, headers: { 'Idempotency-Key': key }, body: { deliveryMode: 'DELIVERY', dropoffPointId: 'pt-pabellon-v' } });
check('reintento con la misma Idempotency-Key -> mismo pedido (200, replayed)', coAgain.status === 200 && coAgain.body.id === orderId && coAgain.headers['idempotent-replayed'] === 'true');
check('total congelado = cotización', co.body.breakdown.total.amountCents === bd.total.amountCents);

const bump = await http('PATCH', '/products/prd-cafe-americano/price', { ...S, body: { priceCents: originalPrice + 10 } });
check('encargado cambia el precio del catálogo', bump.status === 200, bump.body.price);
const frozen = await http('GET', `/orders/${orderId}`, B);
check('el pedido conserva el precio congelado', frozen.body.items.find((i) => i.productId === 'prd-cafe-americano').unitPrice.amountCents === originalPrice);
await http('PATCH', '/products/prd-cafe-americano/price', { ...S, body: { priceCents: originalPrice } });

section('Pago (pasarela falsa determinista) y OTP real');
const pay = await http('POST', `/orders/${orderId}/payments`, { ...B, body: { paymentToken: 'tok_visa_demo' } });
check('pago -> PAGADO', pay.status === 200 && pay.body.status === 'PAGADO', pay.body.paidAt);
const txn = psqlRows('order_svc', `SELECT transaction_id FROM payments WHERE order_id='${orderId}'`)[0];
const whBody = JSON.stringify({ orderId, transactionId: txn, amountCents: co.body.breakdown.total.amountCents, status: 'APPROVED' });
const wh = await http('POST', `/orders/${orderId}/payment-webhook`, {
  token: undefined,
  headers: { 'Content-Type': 'application/json', 'X-Signature': crypto.createHmac('sha256', WEBHOOK_SECRET).update(whBody).digest('hex') },
  body: JSON.parse(whBody),
});
check('webhook repetido (mismo transactionId, firmado) -> 200 sin doble cobro', wh.status === 200 && wh.body.status === 'PAGADO');
const badSig = await http('POST', `/orders/${orderId}/payment-webhook`, { headers: { 'X-Signature': '0'.repeat(64) }, body: JSON.parse(whBody) });
check('webhook con firma inválida -> 401', badSig.status === 401, badSig.body.code);
const mine = await http('GET', `/orders/${orderId}`, B);
const otp = mine.body.deliveryCode;
check('comprador ve su OTP de 6 dígitos', /^[0-9]{6}$/.test(otp ?? ''));
check('el OTP real no es el código estático de desarrollo', otp !== '482913');
const staffView = await http('GET', `/orders/${orderId}`, S);
check('encargado ve el pedido pero NO el OTP', staffView.status === 200 && staffView.body.deliveryCode === null);

section('Cocina y solicitud de reparto (order.ready_for_delivery)');
const incoming = await http('GET', '/cafeterias/caf-central/orders', S);
check('encargado ve el pedido entrante', incoming.body.items.some((o) => o.id === orderId));
check('EN_PREPARACION', (await http('PATCH', `/orders/${orderId}/kitchen-status`, { ...S, body: { status: 'EN_PREPARACION' } })).body.status === 'EN_PREPARACION');
check('LISTO_PARA_REPARTO', (await http('PATCH', `/orders/${orderId}/kitchen-status`, { ...S, body: { status: 'LISTO_PARA_REPARTO' } })).body.status === 'LISTO_PARA_REPARTO');

// Repartidores libres y DISPONIBLES (mismo reinicio reproducible que la demo del ADR)
psql('delivery_svc', `BEGIN;
  UPDATE deliveries SET status='CANCELADO', updated_at=now() WHERE courier_id IN ('courier-001','courier-002') AND status IN ('ASIGNADO','RECOGIDO','EN_CAMINO','EN_INCIDENCIA');
  UPDATE couriers SET availability='NO_DISPONIBLE', location_consent=false, active_delivery_id=NULL WHERE id IN ('courier-001','courier-002');
  COMMIT;`);
for (const c of [c1, c2]) {
  await http('PATCH', '/couriers/me/availability', { token: c.accessToken, body: { availability: 'DISPONIBLE', locationConsent: true } });
  await setCourierLocation(c.accessToken); // RF4.3: elegible con ubicación vigente
}
const offer = await waitFor('oferta creada por el consumidor', async () => {
  const r = await http('GET', '/delivery-offers?status=PENDING', { token: c1.accessToken });
  return r.body.items?.find((o) => o.orderId === orderId);
});
check('delivery-service creó la oferta desde el evento', Boolean(offer), { offerId: offer.id, compensation: offer.compensation });
check('compensación = tarifa de delivery del pedido', Math.round(offer.compensation.amount * 100) === co.body.breakdown.deliveryFee.amountCents);

section('Aceptación exclusiva sobre el pedido real');
const [a1, a2] = await Promise.all([
  http('POST', `/delivery-offers/${offer.id}/accept`, { token: c1.accessToken, headers: { 'Idempotency-Key': `e2e-${RUN}-c1` } }),
  http('POST', `/delivery-offers/${offer.id}/accept`, { token: c2.accessToken, headers: { 'Idempotency-Key': `e2e-${RUN}-c2` } }),
]);
check('aceptaciones concurrentes -> {200, 409}', [a1.status, a2.status].sort().join(',') === '200,409', [a1.status, a2.status]);
const win = a1.status === 200 ? { res: a1, tok: c1.accessToken } : { res: a2, tok: c2.accessToken };
const deliveryId = win.res.body.id;
const W = { token: win.tok };

section('Entrega y confirmación con OTP validado por order-service');
check('RECOGIDO', (await http('PATCH', `/deliveries/${deliveryId}/pickup`, W)).body.status === 'RECOGIDO');
check('EN_CAMINO', (await http('PATCH', `/deliveries/${deliveryId}/start`, W)).body.status === 'EN_CAMINO');
const staticOtp = await http('POST', `/deliveries/${deliveryId}/confirmation`, { ...W, body: { code: '482913' } });
check('OTP estático 482913 RECHAZADO para un pedido real -> 400 INVALID_OTP', staticOtp.status === 400 && staticOtp.body.code === 'INVALID_OTP');
const confirm = await http('POST', `/deliveries/${deliveryId}/confirmation`, { ...W, body: { code: otp } });
check('OTP real -> 200 ENTREGADO', confirm.status === 200 && confirm.body.status === 'ENTREGADO');

const done = await waitFor('pedido COMPLETADO por delivery.delivered', async () => {
  const r = await http('GET', `/orders/${orderId}`, B);
  return r.body.status === 'COMPLETADO' ? r.body : null;
});
check('order-service consumió delivery.delivered -> COMPLETADO', done.status === 'COMPLETADO');

section('Verificación en PostgreSQL (esquema_pedidos)');
const history = psqlRows('order_svc', `SELECT coalesce(from_status,'-') || '->' || to_status FROM order_status_history WHERE order_id='${orderId}' ORDER BY id`);
console.log(`  historial: ${history.join('  ')}`);
check('historial completo de estados', history.join(',') === '-->PENDIENTE_PAGO,PENDIENTE_PAGO->PAGADO,PAGADO->EN_PREPARACION,EN_PREPARACION->LISTO_PARA_REPARTO,LISTO_PARA_REPARTO->COMPLETADO');
const pays = psqlRows('order_svc', `SELECT status, amount_cents FROM payments WHERE order_id='${orderId}'`);
check('un solo pago APPROVED', pays.length === 1 && pays[0].startsWith('APPROVED|'), pays);
const code = psqlRows('order_svc', `SELECT failed_attempts, used_at IS NOT NULL FROM delivery_codes WHERE order_id='${orderId}'`);
check('OTP marcado como usado (1 intento fallido registrado)', code[0] === '1|t', code[0]);
const events = psqlRows('order_svc', `SELECT event_type || ':' || status FROM outbox_events WHERE payload->'data'->>'orderId'='${orderId}' AND event_type <> 'order.status_changed' ORDER BY created_at`);
check('eventos outbox publicados (created, paid, ready_for_delivery)', ['order.created:PUBLISHED', 'order.paid:PUBLISHED', 'order.ready_for_delivery:PUBLISHED'].every((e) => events.includes(e)), events);
check('el OTP nunca aparece en outbox', psqlRows('order_svc', `SELECT count(*) FROM outbox_events WHERE payload::text LIKE '%${otp}%'`)[0] === '0');

console.log(`\n  pedido ${orderId} / entrega ${deliveryId}`);
finish();
