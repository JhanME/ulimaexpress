// [SOLO DESARROLLO] RF4.3 / RF4.4: demo de dos rondas de búsqueda para el mismo pedido.
//
//   node scripts/demo/rondas.mjs preparar [s]  entrega nueva con su ronda 1 acortada a `s` segundos
//                                              (por defecto 30). Solo esa oferta: el plazo normal
//                                              (OFFER_TTL_MINUTES) no cambia para nadie
//   node scripts/demo/rondas.mjs esperar       espera a que el barrido real del backend venza la
//                                              ronda 1 y abra la ronda 2; verifica y muestra ambas
//   node scripts/demo/rondas.mjs ubicar        renueva la ubicación de alex (vigente 15 min)
//   node scripts/demo/rondas.mjs estado        rondas de la entrega y bandeja de alex
//
// El vencimiento NO lo hace el script: lo hace expireOverdue() en el dueño del lease (cada
// OFFER_EXPIRY_SWEEP_SECONDS = 30 s), igual que en producción.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, finish, GATEWAY, http, login, psqlRows, section, setCourierLocation, sleep } from './lib.mjs';

const COURIER = 'alex@aloe.ulima.edu.pe';
const PASS = 'Demo1234!';
const STATE_FILE = process.env.RONDAS_STATE ?? join(tmpdir(), 'rondas-state.json');
const [cmd, arg] = process.argv.slice(2);

const loadState = () => {
  if (!existsSync(STATE_FILE)) throw new Error(`No hay entrega preparada (${STATE_FILE}). Ejecute "preparar".`);
  return JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
};
const rounds = (deliveryId) =>
  psqlRows(
    'delivery_svc',
    `SELECT round_number, id, status, radius_meters, to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
     FROM delivery_offers WHERE delivery_id = '${deliveryId}' ORDER BY round_number`,
  ).map((r) => {
    const [round, id, status, radius, expiresAt] = r.split('|');
    return { round: Number(round), id, status, radius: radius ? Number(radius) : null, expiresAt };
  });
const inbox = async (token) => (await http('GET', '/delivery-offers', { token })).body.items ?? [];
const left = (iso) => Math.round((Date.parse(iso) - Date.now()) / 1000);

async function preparar() {
  const seconds = Number(arg ?? 30);
  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 600) throw new Error('Segundos: entero de 10 a 600');
  section('Entrega nueva (ronda 1)');
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('./prepare-offer.mjs', import.meta.url))], {
    encoding: 'utf-8',
    env: process.env,
  });
  const offerId = out.match(/offerId\s+(\S+)/)?.[1];
  const deliveryId = out.match(/deliveryId\s+(\S+)/)?.[1];
  const orderId = out.match(/orderId\s+(\S+)/)?.[1];
  if (!offerId || !deliveryId) throw new Error(`prepare-offer no devolvió la oferta:\n${out}`);

  // Solo esta oferta (ronda 1, PENDING) se acorta; el barrido real hará el resto.
  const [row] = psqlRows(
    'delivery_svc',
    `UPDATE delivery_offers SET expires_at = now() + interval '${seconds} seconds'
     WHERE id = '${offerId}' AND status = 'PENDING' AND round_number = 1 RETURNING expires_at`,
  );
  check(`ronda 1 acortada a ${seconds} s (solo esta oferta)`, Boolean(row), row);
  writeFileSync(STATE_FILE, JSON.stringify({ deliveryId, orderId, round1: offerId, preparedAt: new Date().toISOString() }, null, 2));

  const c = await login(COURIER, PASS);
  const r1 = (await inbox(c.accessToken)).find((o) => o.id === offerId);
  check(`${COURIER} ve la ronda 1`, r1?.roundNumber === 1, r1 ? `roundNumber=${r1.roundNumber} quedan ${left(r1.expiresAt)} s` : 'no la ve');
  console.log(`
  Gateway     ${GATEWAY}
  Repartidor  ${COURIER} / ${PASS}   (ubicación vigente hasta dentro de 15 min; renovar: ubicar)
  Pedido      ${orderId}
  Entrega     ${deliveryId}
  Ronda 1     ${offerId}   vence en ~${seconds} s: NO aceptarla
  La ronda 2 aparece cuando el barrido (cada 30 s) la venza: hasta ~${seconds + 30} s desde ahora.
  Siguiente: node scripts/demo/rondas.mjs esperar`);
}

async function esperar() {
  const s = loadState();
  const c = await login(COURIER, PASS);
  section('Esperando la ronda 2 (barrido real del backend)');
  let r2 = null;
  for (let i = 0; i < 90 && !r2; i++) {
    r2 = (await inbox(c.accessToken)).find((o) => o.deliveryId === s.deliveryId && o.roundNumber === 2) ?? null;
    if (!r2) await sleep(2000);
  }
  const db = rounds(s.deliveryId);
  console.log(db.map((r) => `  ronda ${r.round}  ${r.id}  ${r.status}  radio=${r.radius} m  expiresAt=${r.expiresAt}`).join('\n'));
  check('ronda 2 visible para alex', r2 !== null, r2 ? `${r2.id} quedan ${left(r2.expiresAt)} s` : 'no apareció en 3 min');
  check('ronda 1 EXPIRED y una sola ronda 2', db.length === 2 && db[0].status === 'EXPIRED' && db[1].status === 'PENDING', db.map((r) => r.status).join(','));
  check('mismo orderId y deliveryId, offerId y expiresAt nuevos', r2?.orderId === s.orderId && r2?.id !== s.round1 && r2?.expiresAt !== db[0].expiresAt);
  check('radio ampliado en la ronda 2', db.length === 2 && db[1].radius > db[0].radius, `${db[0]?.radius} -> ${db[1]?.radius} m`);
  const r1 = (await http('GET', '/delivery-offers?status=EXPIRED', { token: c.accessToken })).body.items?.find((o) => o.id === s.round1);
  const late = await http('POST', `/delivery-offers/${s.round1}/accept`, {
    token: c.accessToken,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  });
  check('aceptar la ronda 1 vencida -> 409 OFFER_EXPIRED', late.status === 409 && late.body?.code === 'OFFER_EXPIRED', `${late.status} ${late.body?.code}`);
  console.log('\n  Ejemplo real (GET /delivery-offers):');
  console.log(JSON.stringify({ ronda1_status_EXPIRED: r1, ronda2_bandeja: r2 }, null, 2));
  console.log('\n  Ahora el celular puede aceptar la ronda 2.');
}

async function ubicar() {
  const c = await login(COURIER, PASS);
  await setCourierLocation(c.accessToken);
  check(`ubicación de ${COURIER} renovada en el punto de recojo`, true);
}

async function estado() {
  const c = await login(COURIER, PASS);
  const me = (await http('GET', '/couriers/me', { token: c.accessToken })).body;
  section(`${COURIER}: ${me.availability}${me.activeDeliveryId ? ` (entrega activa ${me.activeDeliveryId})` : ''}`);
  if (existsSync(STATE_FILE)) {
    const s = loadState();
    rounds(s.deliveryId).forEach((r) => console.log(`  ronda ${r.round}  ${r.id}  ${r.status}  radio=${r.radius} m  quedan ${left(r.expiresAt)} s`));
  }
  for (const o of await inbox(c.accessToken)) console.log(`  bandeja: ${o.id} ronda ${o.roundNumber} quedan ${left(o.expiresAt)} s`);
}

console.log(`\n[RF4.3 rondas] ${cmd ?? ''} (gateway ${GATEWAY})`);
try {
  if (cmd === 'preparar') await preparar();
  else if (cmd === 'esperar') await esperar();
  else if (cmd === 'ubicar') await ubicar();
  else if (cmd === 'estado') await estado();
  else {
    console.log('Uso: node scripts/demo/rondas.mjs preparar [segundos]|esperar|ubicar|estado');
    process.exit(2);
  }
} catch (err) {
  check(`${cmd} terminó sin excepciones`, false, err instanceof Error ? err.message : String(err));
}
finish();
