// [SOLO DESARROLLO] ESC-REP-USAB-01: dos ofertas en la bandeja del repartidor de demo.
//
//   node scripts/demo/usab-ofertas.mjs preparar     libera a los repartidores de demo (completa su
//                                                   entrega activa) y crea 2 ofertas: A y B, ambas
//                                                   con el TTL normal (OFFER_TTL_MINUTES, 30 min)
//   node scripts/demo/usab-ofertas.mjs vencer [s]   deja a la oferta B solo `s` segundos de vigencia
//                                                   (por defecto 20). Ejecutarlo justo antes de abrir
//                                                   su tarjeta en el celular
//   node scripts/demo/usab-ofertas.mjs estado       ofertas del repartidor y segundos restantes
//   node scripts/demo/usab-ofertas.mjs comprobar    tras vencer B: POST accept -> 409 OFFER_EXPIRED
//
// Corre en la máquina de Docker Compose (vencer usa psql en el contenedor de PostgreSQL; solo toca
// la oferta B creada por este script y solo si sigue PENDING).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, finish, GATEWAY, http, login, psqlRows, section } from './lib.mjs';

const COURIER = 'alex@aloe.ulima.edu.pe';
const PASS = 'Demo1234!';
const STATE_FILE = process.env.USAB_STATE ?? join(tmpdir(), 'usab-ofertas-state.json');
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const [cmd, arg] = process.argv.slice(2);

const loadState = () => {
  if (!existsSync(STATE_FILE)) throw new Error(`No hay ofertas preparadas (${STATE_FILE}). Ejecute "preparar".`);
  return JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
};
const inbox = async (token) => (await http('GET', '/delivery-offers', { token })).body.items ?? [];
const left = (iso) => Math.round((Date.parse(iso) - Date.now()) / 1000);

async function preparar() {
  section('Dos ofertas para el repartidor de demo');
  const out = execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./prepare-offer.mjs', import.meta.url)), '--cantidad', '2'],
    { encoding: 'utf-8', env: process.env },
  );
  const ids = [...out.matchAll(/offerId\s+(\S+)/g)].map((m) => m[1]);
  if (ids.length !== 2) throw new Error(`prepare-offer no devolvió 2 ofertas:\n${out}`);
  const [a, b] = ids;
  writeFileSync(STATE_FILE, JSON.stringify({ a, b, preparedAt: new Date().toISOString() }, null, 2));

  const c = await login(COURIER, PASS);
  const me = (await http('GET', '/couriers/me', { token: c.accessToken })).body;
  const items = await inbox(c.accessToken);
  const oa = items.find((o) => o.id === a);
  const ob = items.find((o) => o.id === b);
  check(`${COURIER} DISPONIBLE y sin entrega activa`, me.availability === 'DISPONIBLE' && !me.activeDeliveryId, `${me.availability} ${me.activeDeliveryId ?? ''}`);
  check('las dos ofertas están en su bandeja', Boolean(oa && ob), `${items.length} oferta(s)`);
  check('expiresAt en ISO 8601 (UTC)', ISO.test(oa?.expiresAt ?? '') && ISO.test(ob?.expiresAt ?? ''), `${oa?.expiresAt} / ${ob?.expiresAt}`);
  console.log(`
  Gateway     ${GATEWAY}
  Repartidor  ${COURIER} / ${PASS}
  Oferta A    ${a}   vence ${oa?.expiresAt} (~${oa ? Math.round(left(oa.expiresAt) / 60) : '?'} min): aceptarla
  Oferta B    ${b}   vence ${ob?.expiresAt}
  Antes de abrir la tarjeta de B: node scripts/demo/usab-ofertas.mjs vencer 20`);
}

async function vencer() {
  const { b } = loadState();
  const seconds = Number(arg ?? 20);
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 600) throw new Error('Segundos: entero de 5 a 600');
  section(`Oferta B vence en ${seconds} s`);
  const [row] = psqlRows(
    'delivery_svc',
    `UPDATE delivery_offers SET expires_at = now() + interval '${seconds} seconds' WHERE id = '${b}' AND status = 'PENDING' RETURNING expires_at`,
  );
  if (!check('oferta B sigue PENDING y se acortó', Boolean(row), row ?? 'no está PENDING: vuelva a ejecutar "preparar"')) return;
  const c = await login(COURIER, PASS);
  const ob = (await inbox(c.accessToken)).find((o) => o.id === b);
  check('la bandeja muestra el nuevo expiresAt', Boolean(ob) && ISO.test(ob.expiresAt), `${ob?.expiresAt} (quedan ${ob ? left(ob.expiresAt) : '?'} s)`);
  console.log('\n  Abra ahora la tarjeta de la oferta B en el celular.');
}

async function estado() {
  const s = existsSync(STATE_FILE) ? loadState() : {};
  const c = await login(COURIER, PASS);
  const me = (await http('GET', '/couriers/me', { token: c.accessToken })).body;
  section(`Bandeja de ${COURIER} (${me.availability}${me.activeDeliveryId ? `, entrega activa ${me.activeDeliveryId}` : ''})`);
  for (const o of await inbox(c.accessToken)) {
    const tag = o.id === s.a ? 'A' : o.id === s.b ? 'B' : '-';
    console.log(`  [${tag}] ${o.id}  expiresAt=${o.expiresAt}  quedan ${left(o.expiresAt)} s`);
  }
  for (const [tag, id] of [['A', s.a], ['B', s.b]].filter(([, id]) => id)) {
    const [row] = psqlRows('delivery_svc', `SELECT status, expires_at FROM delivery_offers WHERE id = '${id}'`);
    console.log(`  ${tag} en la base: ${row}`);
  }
}

async function comprobar() {
  const { b } = loadState();
  const c = await login(COURIER, PASS);
  section('Aceptar la oferta B vencida');
  const r = await http('POST', `/delivery-offers/${b}/accept`, {
    token: c.accessToken,
    headers: { 'Idempotency-Key': `usab-${b}-${Date.now()}` },
  });
  check('POST accept -> 409 OFFER_EXPIRED', r.status === 409 && r.body?.code === 'OFFER_EXPIRED', `${r.status} ${JSON.stringify(r.body)}`);
}

console.log(`\n[ESC-REP-USAB-01] ${cmd ?? ''} (gateway ${GATEWAY})`);
try {
  if (cmd === 'preparar') await preparar();
  else if (cmd === 'vencer') await vencer();
  else if (cmd === 'estado') await estado();
  else if (cmd === 'comprobar') await comprobar();
  else {
    console.log('Uso: node scripts/demo/usab-ofertas.mjs preparar|vencer [segundos]|estado|comprobar');
    process.exit(2);
  }
} catch (err) {
  check(`${cmd} terminó sin excepciones`, false, err instanceof Error ? err.message : String(err));
}
finish();
