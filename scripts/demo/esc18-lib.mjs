// Utilidades de ESC-18 compartidas por esc18-failover.mjs y esc18-flutter.mjs.
// Se ejecutan en la máquina que corre Docker Compose (docker exec/inspect/start/restart).
import { execFileSync } from 'node:child_process';
import { check, psqlRows, section, sleep } from './lib.mjs';

export const PRIMARY = process.env.DELIVERY_PRIMARY_CONTAINER ?? 'ulexpress-delivery-service';
export const BACKUP = process.env.DELIVERY_BACKUP_CONTAINER ?? 'ulexpress-delivery-service-backup';
export const GATEWAY_CONTAINER = process.env.GATEWAY_CONTAINER ?? 'ulexpress-api-gateway';
export const RABBIT_CONTAINER = process.env.RABBIT_CONTAINER ?? 'ulexpress-rabbitmq';
export const ROLE = 'delivery_svc';

export const docker = (...a) =>
  execFileSync('docker', a, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const tryDocker = (...a) => {
  try {
    return { ok: true, out: docker(...a) };
  } catch (err) {
    return { ok: false, out: String(err.stderr ?? err.message).trim() };
  }
};
export const running = (c) => tryDocker('inspect', '-f', '{{.State.Running}}', c).out === 'true';
export const health = (c) =>
  tryDocker('inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', c).out;
/** /health/writer dentro del contenedor (los puertos no se publican). */
export const writer = (c) => {
  const r = tryDocker('exec', c, 'wget', '-q', '-O', '-', 'http://127.0.0.1:3003/health/writer');
  return r.ok ? JSON.parse(r.out) : { writer: false, raw: r.out };
};
export const lease = () => {
  const [row] = psqlRows(ROLE, `SELECT holder, fencing_token, expires_at > now() FROM service_leases WHERE name = 'delivery-writer'`);
  const [holder, token, valid] = (row ?? '').split('|');
  return { holder, token: Number(token), valid: valid === 't' };
};
export const consumers = () => {
  const r = tryDocker('exec', RABBIT_CONTAINER, 'rabbitmqctl', '-q', 'list_queues', 'name', 'consumers');
  return r.ok
    ? r.out.split('\n').filter((l) => /^delivery-service\.[a-z-]+\s/.test(l)).map((l) => l.trim().replace(/\s+/g, '='))
    : ['(sin datos de RabbitMQ)'];
};
export const waitFor = async (cond, ms, step = 500) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await cond()) return Date.now() - t;
    await sleep(step);
  }
  return null;
};
export const log = (m) => console.log(`  ${m}`);

/** Deja el sistema como al principio: ambos corriendo y el principal con el lease. */
export async function restoreNormal(evidence = {}) {
  section('Restauración del estado normal');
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
