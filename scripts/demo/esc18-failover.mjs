// ESC-18 (disponibilidad de Reparto y Seguimiento): failover de lectura Y escritura con lease de
// escritor único y fencing token en PostgreSQL (ADR 4.4, decisión 4).
//
// 1. Prepara una entrega de prueba en RECOGIDO.
// 2. Detiene SOLO el contenedor principal de delivery-service.
// 3. Por el mismo gateway consulta la entrega y la pasa a EN_CAMINO desde el respaldo (<= 60 s).
// 4. Verifica el mismo deliveryId, el historial previo y una sola transición a EN_CAMINO.
// 5. Reinicia el principal y verifica que no pueda escribir mientras el respaldo conserve el lease.
// 6. Restaura el estado normal (principal escritor) SIEMPRE, aunque falle una verificación.
//
// Se ejecuta en la máquina que corre Docker Compose (usa docker stop/start/restart/exec/logs).
//   npm run demo:esc18
//   npm run demo:esc18 -- --sin-restaurar   (deja el respaldo como escritor, para mostrarlo)
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { check, finish, GATEWAY, http, login, psqlRows, section, sleep } from './lib.mjs';

const PRIMARY = process.env.DELIVERY_PRIMARY_CONTAINER ?? 'ulexpress-delivery-service';
const BACKUP = process.env.DELIVERY_BACKUP_CONTAINER ?? 'ulexpress-delivery-service-backup';
const GATEWAY_CONTAINER = process.env.GATEWAY_CONTAINER ?? 'ulexpress-api-gateway';
const RABBIT_CONTAINER = process.env.RABBIT_CONTAINER ?? 'ulexpress-rabbitmq';
const ROLE = 'delivery_svc';
const RTO_MS = 60_000;
const PASS = 'Demo1234!';
const RESTORE = !process.argv.includes('--sin-restaurar');

const docker = (...a) =>
  execFileSync('docker', a, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryDocker = (...a) => {
  try {
    return { ok: true, out: docker(...a) };
  } catch (err) {
    return { ok: false, out: String(err.stderr ?? err.message).trim() };
  }
};
const running = (c) => tryDocker('inspect', '-f', '{{.State.Running}}', c).out === 'true';
const health = (c) =>
  tryDocker('inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', c).out;
/** /health/writer dentro del contenedor (los puertos no se publican). */
const writer = (c) => {
  const r = tryDocker('exec', c, 'wget', '-q', '-O', '-', 'http://127.0.0.1:3003/health/writer');
  return r.ok ? JSON.parse(r.out) : { writer: false, raw: r.out };
};
const lease = () => {
  const [row] = psqlRows(ROLE, `SELECT holder, fencing_token, expires_at > now() FROM service_leases WHERE name = 'delivery-writer'`);
  const [holder, token, valid] = (row ?? '').split('|');
  return { holder, token: Number(token), valid: valid === 't' };
};
const consumers = () => {
  const r = tryDocker('exec', RABBIT_CONTAINER, 'rabbitmqctl', '-q', 'list_queues', 'name', 'consumers');
  return r.ok
    ? r.out.split('\n').filter((l) => /^delivery-service\.[a-z-]+\s/.test(l)).map((l) => l.trim().replace(/\s+/g, '='))
    : ['(sin datos de RabbitMQ)'];
};
const waitFor = async (cond, ms, step = 500) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await cond()) return Date.now() - t;
    await sleep(step);
  }
  return null;
};
const evidence = { gateway: GATEWAY, startedAt: new Date().toISOString(), attempts: [] };
const log = (m) => console.log(`  ${m}`);

/** Deja el sistema como al principio: ambos corriendo y el principal con el lease. */
async function restoreNormal() {
  section('7. Restauración del estado normal');
  if (!running(PRIMARY)) {
    log(`$ docker start ${PRIMARY}`);
    docker('start', PRIMARY);
  }
  if (!running(BACKUP)) {
    log(`$ docker start ${BACKUP}`);
    docker('start', BACKUP);
  }
  await waitFor(() => health(PRIMARY) === 'healthy', 60_000);
  if (lease().holder !== 'delivery-primary') {
    // Traspaso ordenado: el respaldo suelta el lease al apagarse (SIGTERM) y el principal lo toma.
    log(`$ docker restart ${BACKUP}     # el respaldo suelta el lease; el principal lo toma`);
    docker('restart', BACKUP);
  }
  const ms = await waitFor(() => writer(PRIMARY).writer === true, 30_000);
  await waitFor(() => health(BACKUP) === 'healthy', 60_000);
  const l = lease();
  check('principal vuelve a ser escritor', ms !== null && l.holder === 'delivery-primary', `${l.holder} token=${l.token}`);
  check('respaldo listo y sin lease', health(BACKUP) === 'healthy' && writer(BACKUP).writer === false, health(BACKUP));
  evidence.restored = { lease: l, ms };
  log(`consumidores RabbitMQ: ${consumers().join(' ')}`);
}

console.log(`\n[ESC-18] Failover de delivery-service con lease + fencing (gateway ${GATEWAY})`);
try {
  // --- 0. Estado inicial ------------------------------------------------------------------------
  section('0. Instancias antes de la prueba');
  if (!running(PRIMARY) || !running(BACKUP) || lease().holder !== 'delivery-primary') {
    log('Estado inicial no normal; se restaura primero.');
    await restoreNormal();
    section('0. Instancias antes de la prueba');
  }
  await waitFor(() => health(BACKUP) === 'healthy', 60_000);
  const l0 = lease();
  check('principal escritor (lease vigente)', l0.holder === 'delivery-primary' && l0.valid && writer(PRIMARY).writer, `token=${l0.token}`);
  check('respaldo healthy (/health/ready) y sin lease', health(BACKUP) === 'healthy' && writer(BACKUP).writer === false, health(BACKUP));
  log(`consumidores RabbitMQ (1 por cola, del escritor): ${consumers().join(' ')}`);
  evidence.leaseBefore = l0;

  // --- 1. Entrega de prueba en RECOGIDO -----------------------------------------------------------
  section('1. Entrega de prueba en RECOGIDO');
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('./prepare-offer.mjs', import.meta.url))], {
    encoding: 'utf-8',
    env: process.env,
  });
  const offerId = out.match(/offerId\s+(\S+)/)?.[1];
  const deliveryId = out.match(/deliveryId\s+(\S+)/)?.[1];
  if (!offerId || !deliveryId) throw new Error(`prepare-offer no devolvió la oferta:\n${out}`);
  const [buyer, courier, courier2] = await Promise.all([
    login('carlos@aloe.ulima.edu.pe', PASS),
    login('alex@aloe.ulima.edu.pe', PASS),
    login('lucia@aloe.ulima.edu.pe', PASS),
  ]);
  const B = { token: buyer.accessToken };
  const C = { token: courier.accessToken };
  const accept = await http('POST', `/delivery-offers/${offerId}/accept`, { ...C, headers: { 'Idempotency-Key': `esc18-${offerId}` } });
  const pick = await http('PATCH', `/deliveries/${deliveryId}/pickup`, C);
  check('aceptación (ESC-17) y recojo -> 200', accept.status === 200 && pick.status === 200, `${accept.status}/${pick.status}`);
  const trackingPath = `/deliveries/${deliveryId}/tracking`;
  log(`deliveryId ${deliveryId}`);
  log(`GET   ${GATEWAY}/api/v1${trackingPath}`);
  log(`PATCH ${GATEWAY}/api/v1/deliveries/${deliveryId}/start`);

  section('2. Antes: el principal atiende');
  const before = await http('GET', trackingPath, B);
  check('GET tracking -> 200 RECOGIDO desde delivery-primary', before.status === 200 && before.body?.status === 'RECOGIDO' && before.headers['x-delivery-instance'] === 'delivery-primary', `${before.status} ${before.body?.status} ${before.headers['x-delivery-instance']}`);
  evidence.before = { instance: before.headers['x-delivery-instance'], body: before.body };
  if (before.body?.status !== 'RECOGIDO') throw new Error('La entrega de prueba no quedó en RECOGIDO');

  // --- 3. Caída del principal -----------------------------------------------------------------------
  section('3. Caída: se detiene SOLO el principal');
  log(`$ docker stop ${PRIMARY}`);
  const t0 = Date.now();
  const sinceIso = new Date(t0 - 1000).toISOString();
  const stopper = spawn('docker', ['stop', PRIMARY], { stdio: 'ignore' });
  const stopped = new Promise((r) => stopper.on('exit', (code) => r({ code, ms: Date.now() - t0 })));
  const at = () => Date.now() - t0;
  const record = (kind, res, tReq) => {
    const a = { kind, tMs: tReq, latencyMs: at() - tReq, status: res.status, instance: res.headers?.['x-delivery-instance'] ?? '-' };
    if (res.status >= 300) a.error = res.body?.code ?? (typeof res.body === 'string' ? res.body.slice(0, 60) : res.body);
    evidence.attempts.push(a);
    log(`t+${String(a.tMs).padStart(5)} ms  ${kind.padEnd(5)} HTTP ${a.status}  instancia=${a.instance}  (${a.latencyMs} ms)${a.error ? `  ${JSON.stringify(a.error)}` : ''}`);
    return a;
  };
  const safeHttp = (m, p, o) => http(m, p, o).catch((err) => ({ status: 0, body: String(err.cause?.code ?? err.message), headers: {} }));

  // 3a. Lectura por el mismo gateway.
  let readOk = null;
  while (at() <= RTO_MS && !readOk) {
    const t = at();
    const r = record('GET', await safeHttp('GET', trackingPath, B), t);
    if (r.status === 200 && r.instance === 'delivery-backup') readOk = r;
    else await sleep(500);
  }
  // 3b. Escritura: PATCH start. Cliente seguro: antes de repetir tras un resultado desconocido
  // (502/504), consulta el estado; si ya está EN_CAMINO no repite.
  let writeOk = null;
  while (at() <= RTO_MS && !writeOk) {
    const t = at();
    const w = record('PATCH', await safeHttp('PATCH', `/deliveries/${deliveryId}/start`, C), t);
    if (w.status === 200) {
      writeOk = w;
      break;
    }
    const cur = await safeHttp('GET', `/deliveries/${deliveryId}`, B);
    if (cur.body?.status === 'EN_CAMINO') {
      writeOk = { ...w, note: 'aplicada por un intento anterior' };
      break;
    }
    await sleep(500);
  }
  const stopInfo = await stopped;
  const readMs = readOk ? readOk.tMs + readOk.latencyMs : null;
  const writeMs = writeOk ? writeOk.tMs + writeOk.latencyMs : null;
  log(`docker stop terminó en ${stopInfo.ms} ms (exit ${stopInfo.code})`);
  evidence.recovery = { readMs, writeMs, stopMs: stopInfo.ms };

  section('4. Después: misma URL, respaldo como escritor');
  const after = await http('GET', trackingPath, B);
  const l1 = lease();
  check('principal detenido', !running(PRIMARY));
  check('respaldo tomó el lease con token mayor', l1.holder === 'delivery-backup' && l1.token > l0.token, `${l0.token} -> ${l1.token}`);
  check('lectura 200 desde delivery-backup', readOk !== null, `${readMs} ms`);
  check('PATCH start 200 desde delivery-backup', writeOk?.status === 200 && writeOk.instance === 'delivery-backup', writeOk ? `${writeOk.status} ${writeOk.instance}` : 'sin éxito');
  check('lectura y escritura recuperadas en <= 60 s', readMs !== null && writeMs !== null && Math.max(readMs, writeMs) <= RTO_MS, `lectura ${readMs} ms, escritura ${writeMs} ms`);
  check('mismo deliveryId', after.body?.deliveryId === before.body.deliveryId, after.body?.deliveryId);
  check('estado EN_CAMINO', after.body?.status === 'EN_CAMINO', after.body?.status);
  const prev = JSON.stringify(before.body.events);
  check('historial previo intacto (RPO 0)', JSON.stringify(after.body?.events?.slice(0, before.body.events.length)) === prev);
  const enCamino = (after.body?.events ?? []).filter((e) => e.status === 'EN_CAMINO').length;
  const [dbEvents] = psqlRows(ROLE, `SELECT count(*) FROM delivery_events WHERE delivery_id = '${deliveryId}' AND status = 'EN_CAMINO'`);
  const [dbOutbox] = psqlRows(ROLE, `SELECT count(*) FROM outbox_events WHERE event_type = 'delivery.en_camino' AND payload::text LIKE '%${deliveryId}%'`);
  check('una sola transición a EN_CAMINO (API, delivery_events, outbox)', enCamino === 1 && dbEvents === '1' && dbOutbox === '1', `api=${enCamino} events=${dbEvents} outbox=${dbOutbox}`);
  log(`consumidores RabbitMQ (ahora del respaldo): ${consumers().join(' ')}`);
  evidence.after = { instance: after.headers['x-delivery-instance'], body: after.body, lease: l1 };

  section('5. Log del respaldo (instancia que respondió)');
  const backupLog = docker('logs', '--since', sinceIso, BACKUP)
    .split('\n')
    .filter((l) => /Writer lease|Writer port|Background tasks|request served/.test(l));
  backupLog.forEach((l) => log(l));
  check('log: respaldo adquirió el lease', backupLog.some((l) => l.includes('Writer lease acquired')));
  check('log: respaldo sirvió el PATCH start (200)', backupLog.some((l) => l.includes('"method":"PATCH"') && l.includes('/start') && l.includes('"status":200')));
  const gwLog = docker('logs', '--since', sinceIso, GATEWAY_CONTAINER)
    .split('\n')
    .filter((l) => l.includes(`/deliveries/${deliveryId}`) && l.includes('instance='));
  log('gateway:');
  gwLog.forEach((l) => log(`  ${l}`));
  evidence.backupLog = backupLog;
  evidence.gatewayLog = gwLog;

  // --- 6. Regresa el principal: no debe escribir --------------------------------------------------
  section('6. Reinicio del principal: no escribe mientras el respaldo tenga el lease');
  log(`$ docker start ${PRIMARY}`);
  docker('start', PRIMARY);
  await waitFor(() => health(PRIMARY) === 'healthy', 60_000);
  await sleep(3000); // varias rondas de renovación
  const pw = writer(PRIMARY);
  const l2 = lease();
  check('principal healthy pero SIN lease', health(PRIMARY) === 'healthy' && pw.writer === false, JSON.stringify(pw.lease ?? pw.raw));
  check('el respaldo conserva el lease (mismo token)', l2.holder === 'delivery-backup' && l2.token === l1.token, `token=${l2.token}`);
  const port = tryDocker('exec', PRIMARY, 'wget', '-q', '-O', '-', 'http://127.0.0.1:3013/health');
  check('puerto de escritor del principal cerrado', !port.ok, port.out.split('\n')[0]);
  const direct = tryDocker('exec', PRIMARY, 'wget', '-q', '-O', '-', '--header', `Authorization: Bearer ${courier.accessToken}`, '--post-data', '{}', `http://127.0.0.1:3003/api/v1/deliveries/${deliveryId}/incident`);
  check('escritura HTTP directa al principal -> 503 NOT_LEASE_HOLDER', !direct.ok && direct.out.includes('503'), direct.out.split('\n')[0]);
  let fenced = '';
  try {
    psqlRows(ROLE, `BEGIN; SELECT set_config('ulexpress.instance_id','delivery-primary',true), set_config('ulexpress.fencing_token','${l0.token}',true); UPDATE deliveries SET updated_at = updated_at WHERE id = '${deliveryId}'; COMMIT;`);
  } catch (err) {
    fenced = String(err.stderr ?? err.message);
  }
  check(`PostgreSQL rechaza una escritura con el token anterior del principal (${l0.token})`, fenced.includes('WRITE_FENCED'), fenced.split('\n').find((l) => l.includes('WRITE_FENCED'))?.trim());
  const gwWrite = await http('PATCH', '/couriers/me/availability', { token: courier2.accessToken, body: { availability: 'DISPONIBLE', locationConsent: true } });
  // Se verifica el enrutamiento, no la regla de negocio: si la repartidora tiene una entrega activa
  // el servicio responde 409 COURIER_HAS_ACTIVE_DELIVERY, igualmente desde el escritor.
  check('escritura por el gateway la atiende el respaldo (escritor)', gwWrite.status < 500 && gwWrite.headers['x-delivery-instance'] === 'delivery-backup', `${gwWrite.status} ${gwWrite.body?.code ?? ''} ${gwWrite.headers['x-delivery-instance']}`);
  evidence.primaryReturned = { writer: pw, lease: l2, directWrite: direct.out, fenced, gatewayWrite: gwWrite.headers['x-delivery-instance'] };
} catch (err) {
  check('la prueba terminó sin excepciones', false, err instanceof Error ? err.message : String(err));
} finally {
  if (RESTORE) {
    try {
      await restoreNormal();
    } catch (err) {
      check('restauración', false, err instanceof Error ? err.message : String(err));
    }
  } else {
    console.log(`\n  Sin restaurar. Volver a la normalidad: docker start ${PRIMARY} && docker restart ${BACKUP}`);
  }
  const file = fileURLToPath(new URL(`../../docs/evidencia/esc18-failover-${Date.now()}.json`, import.meta.url));
  writeFileSync(file, JSON.stringify(evidence, null, 2));
  console.log(`\nEvidencia: ${file}`);
}
finish();
