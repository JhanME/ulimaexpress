// Demostración en vivo del ADR "Aceptación exclusiva de una oferta" (vía API Gateway).
//
// 1. Prepara datos reproducibles: 2 repartidores habilitados y DISPONIBLES, una entrega sin
//    asignación y una oferta vigente compartida (IDs nuevos por ejecución; la auditoría previa
//    no se borra porque es append-only).
// 2. Lanza dos aceptaciones concurrentes -> una 200 y otra 409 OFFER_ALREADY_ASSIGNED.
// 3. Verifica en PostgreSQL: una asignación activa, un repartidor OCUPADO, auditoría append-only,
//    un solo evento outbox (publicado en RabbitMQ) y reintento idempotente con la misma clave.
// 4. Guarda la evidencia en docs/evidencia/.
//
// Uso: node scripts/demo/adr-accept-race.mjs   (requiere docker compose up)
import fs from 'node:fs';
import path from 'node:path';
import { check, finish, http, login, psql, psqlExpectError, psqlRows, section, setCourierLocation, sleep } from './lib.mjs';

const ROLE = 'delivery_svc';
const RABBIT = process.env.RABBITMQ_MGMT_URL ?? 'http://localhost:15672';
const RABBIT_AUTH = 'Basic ' + Buffer.from('ulexpress:ulexpress_dev_pass').toString('base64');
const RUN = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
const DELIVERY = `delivery-adr-${RUN}`;
const OFFER = `offer-adr-${RUN}`;
const ORDER = `order-adr-${RUN}`;
const evidence = { run: RUN, deliveryId: DELIVERY, offerId: OFFER, orderId: ORDER };

async function rabbit(method, p, body) {
  const res = await fetch(`${RABBIT}/api${p}`, {
    method,
    headers: { Authorization: RABBIT_AUTH, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.ok ? (res.status === 204 || res.status === 201 ? null : res.json()) : null;
}

section(`Preparación de datos reproducibles (run ${RUN})`);
// Liberar a los repartidores de demo de entregas activas de ejecuciones anteriores.
psql(
  ROLE,
  `BEGIN;
   UPDATE deliveries SET status = 'CANCELADO', updated_at = now()
     WHERE courier_id IN ('courier-001','courier-002')
       AND status IN ('ASIGNADO','RECOGIDO','EN_CAMINO','EN_INCIDENCIA');
   UPDATE couriers SET availability = 'NO_DISPONIBLE', location_consent = false,
     active_delivery_id = NULL, enabled = true, updated_at = now()
     WHERE id IN ('courier-001','courier-002');
   INSERT INTO deliveries (id, order_id, buyer_id, status, pickup, dropoff)
     VALUES ('${DELIVERY}', '${ORDER}', 'usr-buyer-001', 'BUSCANDO_REPARTIDOR',
       '{"label":"Cafeteria Central","building":"Edificio F","latitude":-12.08473,"longitude":-76.97141}',
       '{"label":"Aula V-305","building":"Pabellon V","latitude":-12.08591,"longitude":-76.97031}');
   INSERT INTO delivery_offers (id, delivery_id, order_id, pickup, dropoff, distance_meters,
       estimated_minutes, compensation_cents, currency, status, expires_at)
     SELECT '${OFFER}', id, order_id, pickup, dropoff, 620, 9, 350, 'PEN', 'PENDING', now() + interval '15 minutes'
     FROM deliveries WHERE id = '${DELIVERY}';
   INSERT INTO audit_logs (actor_id, entity_type, entity_id, action, metadata)
     VALUES ('adr-demo-script', 'DELIVERY', '${DELIVERY}', 'ADR_DEMO_SETUP', '{"run":"${RUN}"}');
   COMMIT;`,
);
console.log(`  entrega ${DELIVERY} (BUSCANDO_REPARTIDOR) y oferta ${OFFER} (PENDING, vence en 15 min)`);

// Cola de observación en RabbitMQ (solo demo) para probar que el evento outbox llegó al broker.
const QUEUE = 'adr-demo.delivery-assigned';
await rabbit('PUT', `/queues/%2F/${QUEUE}`, { durable: false, auto_delete: false });
await rabbit('POST', `/bindings/%2F/e/ulexpress.events/q/${QUEUE}`, { routing_key: 'delivery.assigned' });
await rabbit('DELETE', `/queues/%2F/${QUEUE}/contents`);

const [c1, c2] = await Promise.all([
  login('alex@aloe.ulima.edu.pe', 'Demo1234!'),
  login('lucia@aloe.ulima.edu.pe', 'Demo1234!'),
]);
check('repartidor 1 habilitado (courierEnabled)', c1.user.courierEnabled === true, c1.user.id);
check('repartidor 2 habilitado (courierEnabled)', c2.user.courierEnabled === true, c2.user.id);

for (const c of [c1, c2]) {
  const r = await http('PATCH', '/couriers/me/availability', {
    token: c.accessToken,
    body: { availability: 'DISPONIBLE', locationConsent: true },
  });
  check(`${c.user.id} -> DISPONIBLE`, r.status === 200 && r.body.availability === 'DISPONIBLE', r.body.courierId);
  await setCourierLocation(c.accessToken); // RF4.3: elegible con ubicación vigente
}
for (const c of [c1, c2]) {
  const r = await http('GET', '/delivery-offers?status=PENDING', { token: c.accessToken });
  check(`${c.user.id} ve la oferta compartida ${OFFER}`, r.body.items.some((o) => o.id === OFFER));
}

section('Carrera: dos aceptaciones concurrentes');
const key1 = `adr-${RUN}-courier-001`;
const key2 = `adr-${RUN}-courier-002`;
const t0 = Date.now();
const [r1, r2] = await Promise.all([
  http('POST', `/delivery-offers/${OFFER}/accept`, { token: c1.accessToken, headers: { 'Idempotency-Key': key1 } }),
  http('POST', `/delivery-offers/${OFFER}/accept`, { token: c2.accessToken, headers: { 'Idempotency-Key': key2 } }),
]);
const elapsed = Date.now() - t0;
console.log(`  repartidor 1 -> HTTP ${r1.status} ${JSON.stringify(r1.body)}`);
console.log(`  repartidor 2 -> HTTP ${r2.status} ${JSON.stringify(r2.body)}`);
console.log(`  (ambas solicitudes resueltas en ${elapsed} ms)`);
check('estados = {200, 409}', [r1.status, r2.status].sort().join(',') === '200,409');
const [winner, loser, winnerKey, loserKey, winnerTok, loserTok] =
  r1.status === 200 ? [r1, r2, key1, key2, c1, c2] : [r2, r1, key2, key1, c2, c1];
check('perdedor recibe code OFFER_ALREADY_ASSIGNED', loser.body?.code === 'OFFER_ALREADY_ASSIGNED', loser.body?.code);
check('ganador recibe status ASIGNADO', winner.body?.status === 'ASIGNADO', winner.body?.courierId);
evidence.race = {
  elapsedMs: elapsed,
  courier1: { userId: c1.user.id, status: r1.status, body: r1.body },
  courier2: { userId: c2.user.id, status: r2.status, body: r2.body },
};

section('Reintentos con Idempotency-Key');
const retry = await http('POST', `/delivery-offers/${OFFER}/accept`, {
  token: winnerTok.accessToken,
  headers: { 'Idempotency-Key': winnerKey },
});
check('reintento del ganador con la misma clave -> 200', retry.status === 200);
check('cabecera Idempotent-Replayed: true', retry.headers['idempotent-replayed'] === 'true');
check('cuerpo idéntico al resultado anterior', JSON.stringify(retry.body) === JSON.stringify(winner.body));
const loserRetry = await http('POST', `/delivery-offers/${OFFER}/accept`, {
  token: loserTok.accessToken,
  headers: { 'Idempotency-Key': loserKey },
});
check('reintento del perdedor sigue en 409 (no se almacenan fallos)', loserRetry.status === 409, loserRetry.body?.code);
evidence.retry = { status: retry.status, replayed: retry.headers['idempotent-replayed'], sameBody: JSON.stringify(retry.body) === JSON.stringify(winner.body) };

section('Verificación en PostgreSQL (esquema_reparto)');
await sleep(3000); // OutboxDispatcher publica cada 2 s

const active = psqlRows(ROLE, `SELECT id, status, courier_id FROM deliveries WHERE order_id = '${ORDER}' AND status IN ('ASIGNADO','RECOGIDO','EN_CAMINO','EN_INCIDENCIA')`);
check('una sola asignación activa para el pedido', active.length === 1, active);

const busy = psqlRows(ROLE, `SELECT id, availability, active_delivery_id FROM couriers WHERE id IN ('courier-001','courier-002') ORDER BY id`);
const busyCount = busy.filter((r) => r.includes('|OCUPADO|')).length;
check('un solo repartidor OCUPADO', busyCount === 1, busy);
check('el OCUPADO es el ganador y apunta a la entrega', busy.some((r) => r === `${winner.body.courierId}|OCUPADO|${DELIVERY}`));

const offerRow = psqlRows(ROLE, `SELECT status, courier_id FROM delivery_offers WHERE id = '${OFFER}'`);
check('oferta ACCEPTED por el ganador', offerRow[0] === `ACCEPTED|${winner.body.courierId}`, offerRow[0]);

const audit = psqlRows(ROLE, `SELECT id, action, entity_type, actor_id, created_at FROM audit_logs WHERE entity_id IN ('${DELIVERY}','${OFFER}') ORDER BY id`);
console.log('  audit_logs:');
audit.forEach((a) => console.log(`    ${a}`));
check('auditoría: 1 DELIVERY_ASSIGNED', audit.filter((a) => a.includes('|DELIVERY_ASSIGNED|')).length === 1);
check('auditoría: intento perdedor registrado (DELIVERY_OFFER_ACCEPT_REJECTED)', audit.some((a) => a.includes('|DELIVERY_OFFER_ACCEPT_REJECTED|')));
check('auditoría: reintento idempotente registrado (DELIVERY_OFFER_ACCEPT_REPLAYED)', audit.some((a) => a.includes('|DELIVERY_OFFER_ACCEPT_REPLAYED|')));

const updErr = psqlExpectError(ROLE, `UPDATE audit_logs SET action = 'TAMPERED' WHERE entity_id = '${DELIVERY}'`);
check('append-only: UPDATE sobre audit_logs rechazado por PostgreSQL', updErr !== null && /append-only/.test(updErr), updErr?.split('\n')[0]);
const delErr = psqlExpectError(ROLE, `DELETE FROM audit_logs WHERE entity_id = '${DELIVERY}'`);
check('append-only: DELETE sobre audit_logs rechazado por PostgreSQL', delErr !== null && /append-only/.test(delErr), delErr?.split('\n')[0]);

const outbox = psqlRows(ROLE, `SELECT id, event_type, status, attempts FROM outbox_events WHERE payload->'data'->>'deliveryId' = '${DELIVERY}' ORDER BY created_at`);
check('un solo evento outbox para la entrega', outbox.length === 1, outbox);
check('evento delivery.assigned PUBLISHED', /\|delivery\.assigned\|PUBLISHED\|/.test(outbox[0] ?? ''), outbox[0]);

const idem = psqlRows(ROLE, `SELECT user_id, idempotency_key, resource_id, response_status FROM idempotency_keys WHERE resource_id = '${OFFER}'`);
check('una sola clave de idempotencia almacenada (la del ganador)', idem.length === 1 && idem[0].includes(winnerKey), idem);

// Se leen los mensajes (con requeue) en vez de usar contadores: las estadísticas de la API
// de gestión se refrescan cada ~5 s.
const got = (await rabbit('POST', `/queues/%2F/${QUEUE}/get`, { count: 50, ackmode: 'ack_requeue_true', encoding: 'auto' })) ?? [];
const forRun = got.map((m) => JSON.parse(m.payload)).filter((e) => e.data?.deliveryId === DELIVERY);
const msgs = forRun.length;
check('RabbitMQ: exactamente 1 delivery.assigned de esta entrega llegó al broker', msgs === 1, forRun.map((e) => ({ eventId: e.eventId, eventType: e.eventType })));

evidence.postgres = { active, couriers: busy, offer: offerRow, audit, appendOnly: { update: updErr?.split('\n')[0], delete: delErr?.split('\n')[0] }, outbox, idempotencyKeys: idem };
evidence.rabbitmq = { queue: QUEUE, messages: msgs };

const dir = path.join(process.cwd(), 'docs', 'evidencia');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `adr-accept-race-${RUN}.json`);
fs.writeFileSync(file, JSON.stringify(evidence, null, 2));
console.log(`\nEvidencia guardada en ${path.relative(process.cwd(), file)}`);
finish();
