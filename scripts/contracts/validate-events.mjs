// Valida los payloads reales del outbox (PostgreSQL) contra contratos/eventos/*.v1.json.
// Uso: node scripts/contracts/validate-events.mjs   (requiere docker compose up)
import { readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import Ajv from 'ajv';

const dir = 'contratos/eventos';
const ajv = new Ajv({ allErrors: true, strict: false, validateSchema: false });
const formats = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  'date-time': (s) => !Number.isNaN(Date.parse(s)) && /T/.test(s),
};
for (const [k, v] of Object.entries(formats)) ajv.addFormat(k, v);

const validators = {};
for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
  const schema = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
  delete schema.$schema;
  validators[schema.properties.eventType.const] = ajv.compile(schema);
}

let failed = 0;
let checked = 0;
for (const role of ['user_svc', 'order_svc', 'catalog_svc', 'delivery_svc']) {
  const out = execFileSync('docker', ['exec', 'ulexpress-postgres', 'psql', '-U', role, '-d', 'ulexpress', '-tAc',
    'SELECT payload::text FROM outbox_events ORDER BY created_at DESC LIMIT 500'], { encoding: 'utf8' });
  for (const line of out.split('\n').filter(Boolean)) {
    const ev = JSON.parse(line);
    const validate = validators[ev.eventType];
    if (!validate) { console.log(`  [SKIP] sin contrato: ${ev.eventType}`); continue; }
    checked++;
    if (!validate(ev)) { failed++; console.log(`  [FAIL] ${ev.eventType} ${ev.eventId}`, JSON.stringify(validate.errors)); }
  }
}
console.log(`\n${checked} eventos validados contra ${Object.keys(validators).length} contratos; ${failed} inválidos`);
process.exit(failed ? 1 : 0);
