// Utilidades compartidas por los scripts de demostración (sin dependencias externas).
import { execFileSync } from 'node:child_process';

export const GATEWAY = process.env.GATEWAY_URL ?? 'http://localhost:3001';
export const API = `${GATEWAY}/api/v1`;
export const PG_CONTAINER = process.env.PG_CONTAINER ?? 'ulexpress-postgres';
export const PG_DB = process.env.POSTGRES_DB ?? 'ulexpress';

let failures = 0;

export async function http(method, path, { token, body, headers = {}, base = API } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json, headers: Object.fromEntries(res.headers) };
}

export async function login(email, password) {
  const res = await http('POST', '/auth/login', { body: { email, password } });
  if (res.status !== 200) throw new Error(`Login ${email} -> ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** Ejecuta SQL dentro del contenedor PostgreSQL con el rol del servicio dueño del esquema. */
export function psql(role, sql) {
  return execFileSync(
    'docker',
    ['exec', '-i', PG_CONTAINER, 'psql', '-U', role, '-d', PG_DB, '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off', '-c', sql],
    { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] },
  ).trim();
}

/** Igual que psql pero devuelve filas como texto separado por '|', sin cabeceras. */
export function psqlRows(role, sql) {
  const out = execFileSync(
    'docker',
    ['exec', '-i', PG_CONTAINER, 'psql', '-U', role, '-d', PG_DB, '-v', 'ON_ERROR_STOP=1', '-tA', '-c', sql],
    { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] },
  ).trim();
  return out ? out.split('\n') : [];
}

export function psqlExpectError(role, sql) {
  try {
    psql(role, sql);
    return null;
  } catch (err) {
    return String(err.stderr ?? err.message).trim();
  }
}

export function check(label, condition, detail) {
  const mark = condition ? 'OK  ' : 'FAIL';
  if (!condition) failures += 1;
  console.log(`  [${mark}] ${label}${detail !== undefined ? ` -> ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  return condition;
}

export function section(title) {
  console.log(`\n=== ${title} ===`);
}

export function finish() {
  console.log(`\nResultado: ${failures === 0 ? 'TODAS LAS VERIFICACIONES OK' : `${failures} VERIFICACION(ES) FALLARON`}`);
  process.exit(failures === 0 ? 0 : 1);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Punto de recojo de los pedidos de demo: Cafetería Central (semilla de catalog-service). */
export const DEMO_PICKUP = { latitude: -12.08473, longitude: -76.97141 };

/**
 * RF4.3: un repartidor solo ve y acepta ofertas con ubicación vigente dentro del radio de la ronda.
 * Registra su ubicación (por defecto, en el punto de recojo) como lo haría la app.
 */
export async function setCourierLocation(token, at = DEMO_PICKUP) {
  const res = await http('PUT', '/couriers/me/location', {
    token,
    body: { ...at, accuracyMeters: 10, capturedAt: new Date().toISOString() },
  });
  if (res.status >= 300) throw new Error(`ubicación -> HTTP ${res.status} ${JSON.stringify(res.body)}`);
  return res;
}
