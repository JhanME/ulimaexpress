// ESC-18 con evidencia en el celular (Flutter): la terminal solo opera el fallo.
//
// A diferencia de esc18-failover.mjs, este script NO hace el PATCH start: lo hace el repartidor
// al pulsar «Iniciar traslado» en la app. Pasos (en la máquina que corre Docker Compose):
//
//   node scripts/demo/esc18-flutter.mjs preparar    entrega en RECOGIDO, principal con el lease,
//                                                   X-Delivery-Instance=delivery-primary
//   node scripts/demo/esc18-flutter.mjs caer        detiene SOLO el principal y mide cuándo la
//                                                   misma URL responde desde delivery-backup
//   (en el celular: ver delivery-backup y pulsar «Iniciar traslado»)
//   node scripts/demo/esc18-flutter.mjs cerrar      verifica una sola transición a EN_CAMINO, mide
//                                                   la recuperación, restaura el principal y guarda
//                                                   la evidencia
//   node scripts/demo/esc18-flutter.mjs restaurar   solo restaura (emergencia)
//   node scripts/demo/esc18-flutter.mjs estado      lease, instancias y cabecera actual
//
// Opciones: PUBLIC_URL=http://<ip-publica>:3001 comprueba también la cabecera por la URL pública.
//           cerrar --sin-restaurar deja el respaldo como escritor.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, finish, GATEWAY, http, login, psqlRows, section, sleep } from './lib.mjs';
import {
  BACKUP,
  docker,
  GATEWAY_CONTAINER,
  health,
  lease,
  log,
  PRIMARY,
  restoreNormal,
  ROLE,
  running,
  waitFor,
  writer,
} from './esc18-lib.mjs';

const PASS = 'Demo1234!';
const BUYER = 'carlos@aloe.ulima.edu.pe';
const COURIER = 'alex@aloe.ulima.edu.pe';
const PUBLIC_URL = process.env.PUBLIC_URL?.replace(/\/+$/, '');
const STATE_FILE = process.env.ESC18_STATE ?? join(tmpdir(), 'esc18-flutter-state.json');
const RTO_MS = 60_000;
const cmd = process.argv[2];

const loadState = () => {
  if (!existsSync(STATE_FILE)) throw new Error(`No hay ensayo preparado (${STATE_FILE}). Ejecute "preparar".`);
  return JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
};
const saveState = (s) => writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
const safeHttp = (m, p, o) =>
  http(m, p, o).catch((err) => ({ status: 0, body: String(err.cause?.code ?? err.message), headers: {} }));
const inst = (res) => res.headers?.['x-delivery-instance'] ?? '-';
const tracking = (id, token, base) =>
  safeHttp('GET', `/deliveries/${id}/tracking`, { token, ...(base ? { base: `${base}/api/v1` } : {}) });

/** Líneas JSON del log de un contenedor desde `sinceMs`, con su hora en ms. */
const serviceLog = (container, sinceMs) =>
  docker('logs', '--since', new Date(sinceMs - 1000).toISOString(), container)
    .split('\n')
    .map((l) => {
      try {
        const j = JSON.parse(l);
        return { ...j, ms: Date.parse(j.timestamp) };
      } catch {
        return null;
      }
    })
    .filter((j) => j && j.ms >= sinceMs);
/** Líneas del log de evidencia del gateway para esta entrega, con su hora en ms (campo t=). */
const gatewayLog = (deliveryId, sinceMs) =>
  docker('logs', '--since', new Date(sinceMs - 1000).toISOString(), GATEWAY_CONTAINER)
    .split('\n')
    .filter((l) => l.includes(`/deliveries/${deliveryId}`) && l.includes('instance='))
    .map((l) => {
      const f = Object.fromEntries([...l.matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
      return { line: l, method: l.split(' ')[1], uri: l.split(' ')[2], ...f, ms: Math.round(Number(f.t) * 1000) };
    })
    .filter((g) => !Number.isNaN(g.ms) && g.ms >= sinceMs);
const isPrivate = (ip = '') => /^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip);

async function preparar() {
  section('0. Estado normal: principal escritor, respaldo listo');
  if (!running(PRIMARY) || !running(BACKUP) || lease().holder !== 'delivery-primary') {
    log('Estado inicial no normal; se restaura primero.');
    await restoreNormal();
  }
  await waitFor(() => health(BACKUP) === 'healthy', 60_000);
  const l0 = lease();
  if (!check('principal posee el lease de escritura', l0.holder === 'delivery-primary' && l0.valid && writer(PRIMARY).writer, `holder=${l0.holder} token=${l0.token}`)) finish();
  if (!check('respaldo healthy y sin lease', health(BACKUP) === 'healthy' && writer(BACKUP).writer === false, health(BACKUP))) finish();

  section('1. Entrega de prueba en RECOGIDO');
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('./prepare-offer.mjs', import.meta.url))], {
    encoding: 'utf-8',
    env: process.env,
  });
  const offerId = out.match(/offerId\s+(\S+)/)?.[1];
  const deliveryId = out.match(/deliveryId\s+(\S+)/)?.[1];
  const orderId = out.match(/orderId\s+(\S+)/)?.[1];
  if (!offerId || !deliveryId) throw new Error(`prepare-offer no devolvió la oferta:\n${out}`);
  const [buyer, courier] = await Promise.all([login(BUYER, PASS), login(COURIER, PASS)]);
  const accept = await http('POST', `/delivery-offers/${offerId}/accept`, {
    token: courier.accessToken,
    headers: { 'Idempotency-Key': `esc18-flutter-${offerId}` },
  });
  const pick = await http('PATCH', `/deliveries/${deliveryId}/pickup`, { token: courier.accessToken });
  check('aceptación y recojo -> 200', accept.status === 200 && pick.status === 200, `${accept.status}/${pick.status}`);

  section('2. Cabecera antes de la caída');
  const before = await tracking(deliveryId, buyer.accessToken);
  check(`${GATEWAY} -> 200 RECOGIDO desde delivery-primary`, before.status === 200 && before.body?.status === 'RECOGIDO' && inst(before) === 'delivery-primary', `${before.status} ${before.body?.status} ${inst(before)}`);
  if (PUBLIC_URL) {
    const pub = await tracking(deliveryId, buyer.accessToken, PUBLIC_URL);
    check(`${PUBLIC_URL} (URL del celular) -> 200 RECOGIDO desde delivery-primary`, pub.status === 200 && pub.body?.status === 'RECOGIDO' && inst(pub) === 'delivery-primary', `${pub.status} ${pub.body?.status} ${inst(pub)}`);
  }
  saveState({ deliveryId, offerId, orderId, leaseBefore: l0, eventsBefore: before.body?.events ?? [], preparedAt: new Date().toISOString() });
  const url = PUBLIC_URL ?? GATEWAY;
  console.log(`
  Para el celular (misma URL y misma entrega durante todo el ensayo):
    API_BASE_URL  ${url}
    deliveryId    ${deliveryId}
    seguimiento   GET   ${url}/api/v1/deliveries/${deliveryId}/tracking   (comprador ${BUYER})
    detalle       GET   ${url}/api/v1/deliveries/${deliveryId}            (repartidor ${COURIER})
    botón         PATCH ${url}/api/v1/deliveries/${deliveryId}/start      («Iniciar traslado», ${COURIER})
    contraseña    ${PASS}
  Siguiente: node scripts/demo/esc18-flutter.mjs caer`);
}

async function caer() {
  const s = loadState();
  const buyer = await login(BUYER, PASS);
  section('Comprobación previa (no se detiene nada si falla)');
  const pre = await tracking(s.deliveryId, buyer.accessToken);
  const l0 = lease();
  const ok = [
    check('entrega en RECOGIDO desde delivery-primary', pre.status === 200 && pre.body?.status === 'RECOGIDO' && inst(pre) === 'delivery-primary', `${pre.status} ${pre.body?.status} ${inst(pre)}`),
    check('principal posee el lease', l0.holder === 'delivery-primary' && l0.valid, `holder=${l0.holder} token=${l0.token}`),
    check('respaldo corriendo y healthy', running(BACKUP) && health(BACKUP) === 'healthy', health(BACKUP)),
  ];
  if (ok.includes(false)) finish();

  section('Caída: se detiene SOLO el principal');
  log(`$ docker stop ${PRIMARY}`);
  const t0 = Date.now();
  saveState({ ...s, stoppedAt: t0, leaseAtStop: l0 });
  const stopper = spawn('docker', ['stop', PRIMARY], { stdio: 'ignore' });
  const stopped = new Promise((r) => stopper.on('exit', (code) => r({ code, ms: Date.now() - t0 })));

  // Medición propia por el gateway (independiente del sondeo del celular).
  let readMs = null;
  while (Date.now() - t0 <= RTO_MS && readMs === null) {
    const r = await tracking(s.deliveryId, buyer.accessToken);
    if (r.status === 200 && inst(r) === 'delivery-backup') readMs = Date.now() - t0;
    else await sleep(250);
  }
  await waitFor(() => lease().holder === 'delivery-backup', RTO_MS, 250);
  const st = await stopped;
  const l1 = lease();
  log(`docker stop terminó en ${st.ms} ms (exit ${st.code})`);
  check('principal detenido', !running(PRIMARY));
  check('lectura por la misma URL desde delivery-backup', readMs !== null, readMs !== null ? `${readMs} ms` : 'sin respuesta');
  check('respaldo tomó el lease con token mayor', l1.holder === 'delivery-backup' && l1.token > l0.token, `${l0.token} -> ${l1.token}`);
  saveState({ ...s, stoppedAt: t0, leaseAtStop: l0, readMs, stopMs: st.ms });
  console.log(`
  Ahora, en el celular: ver X-Delivery-Instance=delivery-backup y pulsar «Iniciar traslado».
  Después: node scripts/demo/esc18-flutter.mjs cerrar`);
}

async function cerrar(restore) {
  const s = loadState();
  if (!s.stoppedAt) throw new Error('No consta una caída en este ensayo. Ejecute "caer" primero.');
  const evidence = { kind: 'esc18-flutter', gateway: GATEWAY, publicUrl: PUBLIC_URL, ...s };
  try {
    const buyer = await login(BUYER, PASS);
    section('Esperando EN_CAMINO (el repartidor pulsa «Iniciar traslado»)');
    const waited = await waitFor(async () => (await tracking(s.deliveryId, buyer.accessToken)).body?.status === 'EN_CAMINO', 120_000, 1000);
    const after = await tracking(s.deliveryId, buyer.accessToken);
    check('estado EN_CAMINO', after.body?.status === 'EN_CAMINO', waited === null ? 'no llegó en 120 s' : after.body?.status);
    check('mismo deliveryId', after.body?.deliveryId === s.deliveryId, after.body?.deliveryId);
    check('historial previo intacto (RPO 0)', JSON.stringify(after.body?.events?.slice(0, s.eventsBefore.length)) === JSON.stringify(s.eventsBefore));
    const enCamino = (after.body?.events ?? []).filter((e) => e.status === 'EN_CAMINO').length;
    const [dbEvents] = psqlRows(ROLE, `SELECT count(*) FROM delivery_events WHERE delivery_id = '${s.deliveryId}' AND status = 'EN_CAMINO'`);
    const [dbOutbox] = psqlRows(ROLE, `SELECT count(*) FROM outbox_events WHERE event_type = 'delivery.en_camino' AND payload::text LIKE '%${s.deliveryId}%'`);
    check('una sola transición a EN_CAMINO (API, delivery_events, outbox)', enCamino === 1 && dbEvents === '1' && dbOutbox === '1', `api=${enCamino} events=${dbEvents} outbox=${dbOutbox}`);

    section('Qué vio el gateway (desde la caída)');
    const gw = gatewayLog(s.deliveryId, s.stoppedAt);
    gw.forEach((g) => log(`t+${String(g.ms - s.stoppedAt).padStart(6)} ms  ${g.method.padEnd(5)} ${g.uri.replace(`/api/v1/deliveries/${s.deliveryId}`, '…')}  ${g.status}  instancia=${g.instance}  client=${g.client}${isPrivate(g.client) ? '' : ' (externo)'}`));
    const phoneReads = gw.filter((g) => g.method === 'GET' && !isPrivate(g.client));
    const phoneFirstBackupRead = phoneReads.find((g) => g.status === '200' && g.instance === 'delivery-backup');
    const starts = gw.filter((g) => g.method === 'PATCH' && g.uri.endsWith('/start'));
    const startOk = starts.filter((g) => g.status === '200');
    check('el celular leyó desde delivery-backup por la IP pública', phoneFirstBackupRead !== undefined, phoneFirstBackupRead ? `t+${phoneFirstBackupRead.ms - s.stoppedAt} ms client=${phoneFirstBackupRead.client}` : 'no hay GET externos tras la caída');
    check('PATCH start 200 una sola vez, atendido por delivery-backup', startOk.length === 1 && startOk[0].instance === 'delivery-backup', `${starts.length} intento(s): ${starts.map((g) => `${g.status}/${g.instance}`).join(', ')}`);

    const backupLog = serviceLog(BACKUP, s.stoppedAt);
    const acquired = backupLog.find((j) => j.message === 'Writer lease acquired');
    const writeServed = backupLog.find((j) => j.message === 'request served' && j.meta?.method === 'PATCH' && j.meta?.path?.endsWith(`${s.deliveryId}/start`) && j.meta?.status === 200);
    const writerReadyMs = acquired ? acquired.ms - s.stoppedAt : null;
    const writeMs = writeServed ? writeServed.ms - s.stoppedAt : null;
    const firstAttemptMs = starts[0] ? starts[0].ms - s.stoppedAt : null;
    check('recuperación de lectura y escritura <= 60 s', s.readMs !== null && writerReadyMs !== null && Math.max(s.readMs, writerReadyMs) <= RTO_MS, `lectura ${s.readMs} ms, escritor listo ${writerReadyMs} ms`);

    section('Tiempos (desde docker stop)');
    log(`lectura desde el respaldo (sondeo del script):  ${s.readMs} ms`);
    log(`respaldo con lease de escritor (token ${acquired?.meta?.fencingToken ?? '?'}):     ${writerReadyMs} ms   <- recuperación de escritura`);
    log(`primera lectura del celular desde el respaldo:   ${phoneFirstBackupRead ? phoneFirstBackupRead.ms - s.stoppedAt : '-'} ms (depende de su sondeo)`);
    log(`primer «Iniciar traslado» que llegó al gateway:  ${firstAttemptMs ?? '-'} ms (depende de cuándo se pulsó)`);
    log(`EN_CAMINO guardado por el respaldo:              ${writeMs ?? '-'} ms`);
    Object.assign(evidence, {
      after: { instance: inst(after), body: after.body, lease: lease() },
      recovery: { readMs: s.readMs, writerReadyMs, phoneFirstBackupReadMs: phoneFirstBackupRead ? phoneFirstBackupRead.ms - s.stoppedAt : null, firstStartAttemptMs: firstAttemptMs, writeMs },
      counts: { api: enCamino, deliveryEvents: dbEvents, outbox: dbOutbox, startAttempts: starts.length, startOk: startOk.length },
      gatewayLog: gw.map((g) => g.line),
      backupLog: backupLog.filter((j) => /Writer lease|Writer port|Background tasks/.test(j.message) || (j.message === 'request served' && j.meta?.path?.includes(s.deliveryId))),
    });
  } catch (err) {
    check('el cierre terminó sin excepciones', false, err instanceof Error ? err.message : String(err));
  } finally {
    if (restore) {
      try {
        await restoreNormal(evidence);
      } catch (err) {
        check('restauración', false, err instanceof Error ? err.message : String(err));
      }
      unlinkSync(STATE_FILE);
    } else {
      console.log(`\n  Sin restaurar. Volver a la normalidad: node scripts/demo/esc18-flutter.mjs restaurar`);
    }
    const file = fileURLToPath(new URL(`../../docs/evidencia/esc18-flutter-${Date.now()}.json`, import.meta.url));
    writeFileSync(file, JSON.stringify(evidence, null, 2));
    console.log(`\nEvidencia: ${file}`);
  }
}

async function estado() {
  section('Estado');
  const l = lease();
  log(`lease: holder=${l.holder} token=${l.token} vigente=${l.valid}`);
  log(`${PRIMARY}: ${running(PRIMARY) ? health(PRIMARY) : 'detenido'}  writer=${running(PRIMARY) ? writer(PRIMARY).writer : '-'}`);
  log(`${BACKUP}: ${running(BACKUP) ? health(BACKUP) : 'detenido'}  writer=${running(BACKUP) ? writer(BACKUP).writer : '-'}`);
  if (existsSync(STATE_FILE)) {
    const s = loadState();
    const buyer = await login(BUYER, PASS);
    for (const base of [GATEWAY, PUBLIC_URL].filter(Boolean)) {
      const r = await tracking(s.deliveryId, buyer.accessToken, base);
      log(`${base} ${s.deliveryId}: ${r.status} ${r.body?.status ?? ''} X-Delivery-Instance=${inst(r)}`);
    }
  }
}

console.log(`\n[ESC-18 Flutter] ${cmd ?? ''} (gateway ${GATEWAY}${PUBLIC_URL ? `, pública ${PUBLIC_URL}` : ''})`);
try {
  if (cmd === 'preparar') await preparar();
  else if (cmd === 'caer') await caer();
  else if (cmd === 'cerrar') await cerrar(!process.argv.includes('--sin-restaurar'));
  else if (cmd === 'restaurar') await restoreNormal();
  else if (cmd === 'estado') await estado();
  else {
    console.log('Uso: node scripts/demo/esc18-flutter.mjs preparar|caer|cerrar|restaurar|estado');
    process.exit(2);
  }
} catch (err) {
  check(`${cmd} terminó sin excepciones`, false, err instanceof Error ? err.message : String(err));
}
finish();
