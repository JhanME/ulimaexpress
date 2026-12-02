// [SOLO DESARROLLO] Smoke test de la guía PowerShell del encargado + cadena completa de la demo
// manual (comprador -> cafetería -> repartidor). Todas las acciones van por la API pública;
// PostgreSQL solo se LEE para mostrar evidencia.
// Uso: npm run demo:smoke-encargado
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { check, finish, http, login, psqlRows, section, sleep } from './lib.mjs';

const PASS = 'Demo1234!';
const PS1 = 'scripts/demo/encargado.ps1';
const evidence = { startedAt: new Date().toISOString() };

function ps(...args) {
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, ...args],
    { encoding: 'utf8' },
  );
  console.log(out.replace(/^/gm, '    | ').trimEnd());
  return out;
}

const [buyer, c1, c2] = await Promise.all([
  login('comprador@aloe.ulima.edu.pe', PASS),
  login('repartidor@aloe.ulima.edu.pe', PASS),
  login('repartidor2@aloe.ulima.edu.pe', PASS),
]);
const B = { token: buyer.accessToken };

section('Comprador: catálogo -> carrito -> checkout -> pago (API, como el celular)');
const cat = await http('GET', '/cafeterias/caf-central/products', B);
check('catálogo de caf-central', cat.status === 200 && cat.body.categories.length > 0);
await http('DELETE', '/cart', B);
check(
  'carrito',
  (await http('POST', '/cart/items', { ...B, body: { productId: 'prd-cafe-americano', quantity: 1, notes: '[DEMO DEV] smoke' } })).status === 200,
);
const co = await http('POST', '/orders/checkout', {
  ...B,
  body: { deliveryMode: 'DELIVERY', dropoffPointId: 'pt-biblioteca', dropoffReference: '[DEMO DEV] smoke' },
});
check('checkout -> PENDIENTE_PAGO', co.status === 201 && co.body.status === 'PENDIENTE_PAGO');
const orderId = co.body.id;
const pay = await http('POST', `/orders/${orderId}/payments`, { ...B, body: { paymentToken: 'tok_demo_dev' } });
check('pago -> PAGADO', pay.body.status === 'PAGADO');
const otp = (await http('GET', `/orders/${orderId}`, B)).body.deliveryCode;

section('Encargado (PowerShell): login, listar, preparar, listo');
check('encargado.ps1 -Accion login', ps('-Accion', 'login').includes('Credenciales validas'));
check('encargado.ps1 -Accion listar muestra el pedido', ps('-Accion', 'listar').includes(orderId));
check('-Accion preparar -> EN_PREPARACION', ps('-Accion', 'preparar', '-PedidoId', orderId).includes('EN_PREPARACION'));
check('-Accion listo -> LISTO_PARA_REPARTO', ps('-Accion', 'listo', '-PedidoId', orderId).includes('LISTO_PARA_REPARTO'));

section('order-service: historial y outbox order.ready_for_delivery (lectura)');
const history = psqlRows('order_svc', `SELECT to_status FROM order_status_history WHERE order_id='${orderId}' ORDER BY id`);
check('historial con LISTO_PARA_REPARTO', history.at(-1) === 'LISTO_PARA_REPARTO', history);
let ready = [];
for (let i = 0; i < 20 && !(ready[0] ?? '').endsWith('PUBLISHED'); i++) {
  ready = psqlRows('order_svc', `SELECT id || '|' || status FROM outbox_events WHERE event_type='order.ready_for_delivery' AND payload->'data'->>'orderId'='${orderId}'`);
  if (!(ready[0] ?? '').endsWith('PUBLISHED')) await sleep(500);
}
check('un evento outbox order.ready_for_delivery PUBLISHED (RabbitMQ)', ready.length === 1 && ready[0].endsWith('PUBLISHED'), ready);
const eventId = ready[0]?.split('|')[0];

section('delivery-service: consumo único, entrega y oferta (lectura)');
let offer;
for (let i = 0; i < 40 && !offer; i++) {
  const r = await http('GET', '/delivery-offers?status=PENDING', { token: c1.accessToken });
  offer = r.body.items?.find((o) => o.orderId === orderId);
  if (!offer) await sleep(500);
}
check('oferta PENDING vigente visible para el repartidor', Boolean(offer) && new Date(offer.expiresAt) > new Date(), offer?.id);
const inbox = psqlRows('delivery_svc', `SELECT count(*) FROM inbox_events WHERE event_id='${eventId}'`)[0];
check('evento consumido una sola vez (inbox)', inbox === '1');
const deliveries = psqlRows('delivery_svc', `SELECT id || '|' || status FROM deliveries WHERE order_id='${orderId}'`);
check('una entrega BUSCANDO_REPARTIDOR', deliveries.length === 1 && deliveries[0].endsWith('BUSCANDO_REPARTIDOR'), deliveries);
const visible2 = (await http('GET', '/delivery-offers', { token: c2.accessToken })).body.items.some((o) => o.id === offer?.id);
check('también visible para el segundo repartidor (sin parámetro = PENDING)', visible2);

section('Repartidor: aceptar, seguimiento y OTP');
const accept = await http('POST', `/delivery-offers/${offer.id}/accept`, {
  token: c1.accessToken,
  headers: { 'Idempotency-Key': `smoke-${Date.now()}` },
});
check('aceptación -> 200 ASIGNADO', accept.status === 200 && accept.body.status === 'ASIGNADO', accept.body.code);
const deliveryId = accept.body.id;
const late = await http('POST', `/delivery-offers/${offer.id}/accept`, { token: c2.accessToken });
check('segundo repartidor -> 409 OFFER_ALREADY_ASSIGNED', late.status === 409 && late.body.code === 'OFFER_ALREADY_ASSIGNED');
check('la oferta ya no aparece en la bandeja', !(await http('GET', '/delivery-offers', { token: c2.accessToken })).body.items.some((o) => o.id === offer.id));
const me = await http('GET', '/couriers/me', { token: c1.accessToken });
check('repartidor OCUPADO con la entrega activa', me.body.availability === 'OCUPADO' && me.body.activeDeliveryId === deliveryId);
const assigned = psqlRows('delivery_svc', `SELECT status FROM outbox_events WHERE event_type='delivery.assigned' AND payload->'data'->>'deliveryId'='${deliveryId}'`);
check('un outbox delivery.assigned', assigned.length === 1, assigned);
check('seguimiento disponible', (await http('GET', `/deliveries/${deliveryId}/tracking`, B)).status === 200);
const T = { token: c1.accessToken };
check('RECOGIDO', (await http('PATCH', `/deliveries/${deliveryId}/pickup`, T)).body.status === 'RECOGIDO');
check('EN_CAMINO', (await http('PATCH', `/deliveries/${deliveryId}/start`, T)).body.status === 'EN_CAMINO');
const conf = await http('POST', `/deliveries/${deliveryId}/confirmation`, { ...T, body: { code: otp } });
check('OTP real -> ENTREGADO', conf.status === 200 && conf.body.status === 'ENTREGADO');
let final;
for (let i = 0; i < 30 && final !== 'COMPLETADO'; i++) {
  final = (await http('GET', `/orders/${orderId}`, B)).body.status;
  if (final !== 'COMPLETADO') await sleep(500);
}
check('order-service consumió delivery.delivered -> COMPLETADO', final === 'COMPLETADO');

Object.assign(evidence, {
  orderId,
  orderReadyEvent: ready[0],
  offerId: offer.id,
  deliveryId,
  orderHistory: psqlRows('order_svc', `SELECT to_status FROM order_status_history WHERE order_id='${orderId}' ORDER BY id`),
  deliveryEvents: psqlRows('delivery_svc', `SELECT status FROM delivery_events WHERE delivery_id='${deliveryId}' ORDER BY id`),
  finishedAt: new Date().toISOString(),
});
const file = `docs/evidencia/demo-manual-smoke-${Date.now()}.json`;
writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n');
console.log(`\n  evidencia: ${file}`);
finish();
