// Inyecta ofertas de reparto PENDING a partir de pedidos REALES (flujo completo vía gateway):
// carrito -> checkout -> pago -> cocina LISTO_PARA_REPARTO -> order.ready_for_delivery -> oferta.
// Imprime el OTP real de cada pedido (visible para el comprador) para confirmar la entrega.
// Uso: node scripts/demo/seed-offers.mjs [cantidad=3]
import { http, login, sleep } from './lib.mjs';

const COUNT = Math.max(1, Math.min(10, Number(process.argv[2] ?? 3)));
const PASS = 'Demo1234!';
const POINTS = ['pt-pabellon-v', 'pt-biblioteca', 'pt-pabellon-n'];
const MENUS = [
  [{ productId: 'prd-cafe-americano', quantity: 2 }],
  [{ productId: 'prd-triple', quantity: 1 }, { productId: 'prd-jugo-naranja', quantity: 1 }],
  [{ productId: 'prd-jugo-naranja', quantity: 2 }],
];

function must(res, label) {
  if (res.status >= 300) throw new Error(`${label} -> HTTP ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

const [buyer, staff] = await Promise.all([
  login('comprador@aloe.ulima.edu.pe', PASS),
  login('encargado@ulima.edu.pe', PASS),
]);
const B = { token: buyer.accessToken };
const S = { token: staff.accessToken };

for (const id of ['prd-cafe-americano', 'prd-triple', 'prd-jugo-naranja']) {
  await http('PATCH', `/products/${id}/availability`, { ...S, body: { availability: 'DISPONIBLE' } });
}

const created = [];
for (let i = 0; i < COUNT; i++) {
  await http('DELETE', '/cart', B);
  for (const item of MENUS[i % MENUS.length]) must(await http('POST', '/cart/items', { ...B, body: item }), 'cart');
  const point = POINTS[i % POINTS.length];
  const order = must(
    await http('POST', '/orders/checkout', {
      ...B,
      body: { deliveryMode: 'DELIVERY', dropoffPointId: point, dropoffReference: `Referencia demo ${i + 1}` },
    }),
    'checkout',
  );
  must(await http('POST', `/orders/${order.id}/payments`, { ...B, body: { paymentToken: 'tok_visa_demo' } }), 'pago');
  const otp = (await http('GET', `/orders/${order.id}`, B)).body.deliveryCode;
  for (const status of ['EN_PREPARACION', 'LISTO_PARA_REPARTO']) {
    must(await http('PATCH', `/orders/${order.id}/kitchen-status`, { ...S, body: { status } }), status);
  }
  created.push({ orderId: order.id, point, total: order.breakdown.total.amount, otp });
}

// Espera a que delivery-service consuma los eventos y cree las ofertas
const courier = await login('repartidor2@aloe.ulima.edu.pe', PASS);
let offers = [];
for (let t = 0; t < 30; t++) {
  const res = await http('GET', '/delivery-offers?status=PENDING', { token: courier.accessToken });
  offers = (res.body.items ?? []).filter((o) => created.some((c) => c.orderId === o.orderId));
  if (offers.length === created.length) break;
  await sleep(500);
}

console.log(`\nOfertas PENDING creadas: ${offers.length}/${created.length}\n`);
for (const c of created) {
  const o = offers.find((x) => x.orderId === c.orderId);
  console.log(
    `  ${o?.id ?? '(sin oferta aún)'}  pedido ${c.orderId}  -> ${c.point}  ` +
      `pago S/ ${o?.compensation?.amount ?? '?'}  total S/ ${c.total}  OTP ${c.otp}`,
  );
}
console.log('\nEl OTP lo ve el comprador en GET /api/v1/orders/{id}; úsalo para confirmar la entrega.');
process.exit(offers.length === created.length ? 0 : 1);
