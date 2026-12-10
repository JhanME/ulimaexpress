// [SOLO DESARROLLO] Prepara una oferta de reparto PENDING para la demo manual.
// Todo se hace por la API pública del gateway: no modifica PostgreSQL directamente y no borra
// auditoría (cada paso queda auditado por los servicios).
//
// 1. Libera a los dos repartidores de demo de entregas anteriores:
//    ASIGNADO -> abandono; RECOGIDO/EN_CAMINO -> se completa con su OTP.
// 2. Los deja DISPONIBLE (con consentimiento) y registra su ubicación en el punto de recojo (RF4.3).
// 3. Retira de su bandeja las ofertas PENDING antiguas (rechazo por repartidor, auditado).
// 4. Crea un pedido real DELIVERY: carrito -> checkout -> pago -> cocina LISTO_PARA_REPARTO.
// 5. Espera la oferta creada desde order.ready_for_delivery e imprime offerId y deliveryId.
//    NO acepta la oferta.
//
// Uso: npm run demo:prepare-offer
//      npm run demo:prepare-offer -- --solo-repartidores   (pasos 1-3: sin crear oferta, para la
//                                                         demo manual donde el pedido lo hace el celular)
//      npm run demo:prepare-offer -- --cantidad 2          (pasos 4-5 repetidos: N ofertas a la vez
//                                                         en la bandeja, p. ej. para ESC-REP-USAB-01)
import { http, login, setCourierLocation, sleep } from './lib.mjs';

const PASS = 'Demo1234!';
const DEV_STATIC_OTP = '482913'; // solo para entregas sembradas sin pedido real
const TAG = '[DEV]';
const ONLY_COURIERS = process.argv.includes('--solo-repartidores');
const countArg = process.argv.indexOf('--cantidad');
const COUNT = countArg > 0 ? Number(process.argv[countArg + 1]) : 1;
if (!Number.isInteger(COUNT) || COUNT < 1 || COUNT > 5) throw new Error('--cantidad debe ser un entero de 1 a 5');

function must(res, label) {
  if (res.status >= 300) {
    throw new Error(`${label} -> HTTP ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body;
}
const log = (msg) => console.log(`  ${msg}`);

console.log(`\n${TAG} Preparando oferta (datos de desarrollo)\n`);

const [buyer, staff, c1, c2] = await Promise.all([
  login('carlos@aloe.ulima.edu.pe', PASS),
  login('encargado@ulima.edu.pe', PASS),
  login('alex@aloe.ulima.edu.pe', PASS),
  login('lucia@aloe.ulima.edu.pe', PASS),
]);
const B = { token: buyer.accessToken };
const S = { token: staff.accessToken };
const couriers = [
  { name: 'alex@aloe.ulima.edu.pe', token: c1.accessToken },
  { name: 'lucia@aloe.ulima.edu.pe', token: c2.accessToken },
];

// 1-2. Liberar y dejar DISPONIBLE
console.log('1. Repartidores');
const skipped = [];
for (const c of couriers) {
  const T = { token: c.token };
  const me = must(await http('GET', '/couriers/me', T), `perfil ${c.name}`);
  if (!me.enabled) throw new Error(`${c.name} no está habilitado como repartidor`);
  if (me.activeDeliveryId) {
    const id = me.activeDeliveryId;
    const d = must(await http('GET', `/deliveries/${id}`, T), 'entrega activa');
    log(`${c.name}: entrega activa ${id} (${d.status})`);
    if (d.status === 'ASIGNADO') {
      must(
        await http('POST', `/deliveries/${id}/abandonment`, {
          ...T,
          body: { reason: 'OTHER', notes: `${TAG} liberar repartidor` },
        }),
        'abandono',
      );
      log('  -> abandonada (vuelve a BUSCANDO_REPARTIDOR)');
    } else if (d.status === 'RECOGIDO' || d.status === 'EN_CAMINO') {
      // El OTP real solo lo ve el comprador del pedido. Se intenta con el comprador de demo y con
      // el propio repartidor (pedidos hechos por él mismo). order-service responde 404 también a
      // quien NO es el comprador, así que un 404 no prueba que el pedido no exista: el OTP de
      // desarrollo solo se usa con entregas sembradas (orderId que no es de order-service, `ord-…`).
      // Cualquier otro caso sin OTP: NO se toca la entrega y se omite al repartidor.
      // El OTP se obtiene ANTES de cualquier transición.
      let code = null;
      for (const who of [B, T]) {
        const order = await http('GET', `/orders/${d.orderId}`, who);
        if (order.status === 200 && order.body.deliveryCode) {
          code = order.body.deliveryCode;
          break;
        }
      }
      if (!code && !String(d.orderId).startsWith('ord-')) code = DEV_STATIC_OTP;
      if (!code) {
        log(`  -> OMITIDO: el pedido ${d.orderId} es de otro comprador y no tenemos su OTP;`);
        log('     la entrega no se modifica. Complétela desde la app del comprador/repartidor.');
        skipped.push(c.name);
        continue;
      }
      if (d.status === 'RECOGIDO') must(await http('PATCH', `/deliveries/${id}/start`, T), 'start');
      must(await http('POST', `/deliveries/${id}/confirmation`, { ...T, body: { code } }), 'confirmación');
      log(`  -> completada con ${code === DEV_STATIC_OTP ? 'OTP de desarrollo (entrega sembrada)' : 'el OTP real del pedido'}`);
    } else {
      throw new Error(`No se puede liberar por API una entrega en ${d.status}; resuélvala manualmente.`);
    }
  }
  const av = must(
    await http('PATCH', '/couriers/me/availability', {
      ...T,
      body: { availability: 'DISPONIBLE', locationConsent: true },
    }),
    'disponibilidad',
  );
  // RF4.3: ubicación vigente en el punto de recojo, para ser elegible en la ronda 1.
  await setCourierLocation(c.token);
  log(`${c.name}: ${av.availability} (ubicación en el punto de recojo)`);
}
if (skipped.length === couriers.length) {
  throw new Error(`Ningún repartidor de demo quedó libre (${skipped.join(', ')}). Resuelva sus entregas activas.`);
}

// 3. Bandeja limpia: rechazar (por repartidor) ofertas PENDING antiguas
console.log('2. Bandeja de ofertas');
for (const c of couriers) {
  const T = { token: c.token };
  const pending = must(await http('GET', '/delivery-offers', T), 'bandeja').items;
  for (const o of pending) {
    await http('POST', `/delivery-offers/${o.id}/reject`, T);
  }
  log(`${c.name}: ${pending.length} oferta(s) antigua(s) retirada(s) de su bandeja`);
}

if (ONLY_COURIERS) {
  console.log(`
${TAG} Repartidores libres y DISPONIBLE, bandejas vacías. No se creó oferta.
`);
  process.exit(0);
}

for (let n = 1; n <= COUNT; n++) {
  // 4. Pedido real DELIVERY
  console.log('3. Pedido real (comprador + encargado)');
  await http('PATCH', '/products/prd-cafe-americano/availability', {
    ...S,
    body: { availability: 'DISPONIBLE' },
  });
  await http('DELETE', '/cart', B);
  must(
    await http('POST', '/cart/items', {
      ...B,
      body: { productId: 'prd-cafe-americano', quantity: 1, notes: `${TAG} pedido de prueba` },
    }),
    'carrito',
  );
  const order = must(
    await http('POST', '/orders/checkout', {
      ...B,
      body: {
        deliveryMode: 'DELIVERY',
        dropoffPointId: 'pt-pabellon-v',
        dropoffReference: `${TAG} Aula V-305`,
      },
    }),
    'checkout',
  );
  must(
    await http('POST', `/orders/${order.id}/payments`, { ...B, body: { paymentToken: 'tok_demo_dev' } }),
    'pago',
  );
  const otp = must(await http('GET', `/orders/${order.id}`, B), 'pedido').deliveryCode;
  for (const status of ['EN_PREPARACION', 'LISTO_PARA_REPARTO']) {
    must(await http('PATCH', `/orders/${order.id}/kitchen-status`, { ...S, body: { status } }), status);
  }
  log(`pedido ${order.id}: LISTO_PARA_REPARTO`);

  // 5. Esperar la oferta (consumidor de order.ready_for_delivery)
  let offer;
  for (let i = 0; i < 40 && !offer; i++) {
    const r = await http('GET', '/delivery-offers?status=PENDING', { token: c1.accessToken });
    offer = r.body.items?.find((o) => o.orderId === order.id);
    if (!offer) await sleep(500);
  }
  if (!offer) throw new Error('La oferta no apareció en 20 s: revise RabbitMQ y los logs de delivery-service.');
  const seenBy2 = (await http('GET', '/delivery-offers', { token: c2.accessToken })).body.items.some(
    (o) => o.id === offer.id,
  );

  console.log(`
${TAG} Oferta lista (NO aceptada)
  offerId     ${offer.id}
  deliveryId  ${offer.deliveryId}
  orderId     ${order.id}
  destino     ${offer.dropoff.label}
  pago        S/ ${offer.compensation.amount.toFixed(2)}
  vence       ${offer.expiresAt}
  OTP         ${otp}   (lo ve el comprador en su pedido)
  visible para Alex y Lucia: ${seenBy2 ? 'sí' : 'NO'}
`);
}
