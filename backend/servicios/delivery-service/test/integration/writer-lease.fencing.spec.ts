import { createLogger } from '@ulexpress/shared';
import { loadDeliveryEnv } from '../../src/config/env';
import { createDeliveryDb } from '../../src/infrastructure/database/knex';
import { LEASE_NAME } from '../../src/infrastructure/database/migrations/004_writer_lease_and_fencing';
import { WriterLease } from '../../src/infrastructure/lease/writer-lease';

/**
 * ESC-18 / ADR 4.4 decisión 4: lease de escritor único y fencing token contra PostgreSQL real.
 */
describe('writer lease + fencing token (PostgreSQL)', () => {
  const env = loadDeliveryEnv();
  const admin = createDeliveryDb(env);
  const dbA = createDeliveryDb(env, { fencedInstanceId: 'test-primary' });
  const dbB = createDeliveryDb(env, { fencedInstanceId: 'test-backup' });
  const logger = createLogger('lease-test', 'error');
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const leases: WriterLease[] = [];

  const newLease = (db: typeof dbA, id: string, graceMs: number) => {
    const l = new WriterLease(db, logger, {
      name: LEASE_NAME,
      instanceId: id,
      ttlMs: 2000,
      renewMs: 200,
      takeoverGraceMs: graceMs,
      onAcquire: () => undefined,
      onLose: () => undefined,
    });
    leases.push(l);
    return l;
  };
  const until = async (cond: () => boolean, ms = 6000) => {
    const t = Date.now();
    while (!cond() && Date.now() - t < ms) await sleep(50);
    return cond();
  };
  const audit = (entityId: string) => ({
    actor_id: 'lease-test',
    entity_type: 'TEST',
    entity_id: entityId,
    action: 'ESC18_FENCING_TEST',
    metadata: JSON.stringify({}),
  });

  beforeAll(async () => {
    await admin.migrate.latest();
    await admin('service_leases')
      .where({ name: LEASE_NAME })
      .update({ holder: null, expires_at: new Date(0) });
  });

  afterAll(async () => {
    for (const l of leases) await l.stop();
    await admin('service_leases')
      .where({ name: LEASE_NAME })
      .update({ holder: null, expires_at: new Date(0) });
    await Promise.all([admin.destroy(), dbA.destroy(), dbB.destroy()]);
  });

  it('un solo escritor, token creciente y rechazo del dueño anterior', async () => {
    const a = newLease(dbA, 'test-primary', 0);
    a.start();
    expect(await until(() => a.isHolder())).toBe(true);
    const tokenA = BigInt(a.state().fencingToken!);

    // El dueño escribe con su token.
    await a.transaction((trx) => trx('audit_logs').insert(audit('ok-a')));
    // Una escritura de la app sin token (fuera de transacción fenced) se rechaza.
    await expect(dbA('audit_logs').insert(audit('sin-token'))).rejects.toMatchObject({
      code: 'UXF01',
    });

    // El principal "se congela" (deja de renovar) y el respaldo toma el lease tras vencer.
    await a.stop();
    const b = newLease(dbB, 'test-backup', 300);
    b.start();
    expect(await until(() => b.isHolder())).toBe(true);
    const tokenB = BigInt(b.state().fencingToken!);
    expect(tokenB).toBe(tokenA + 1n);
    expect(a.isHolder()).toBe(false);

    // El principal anterior intenta escribir con su token viejo: PostgreSQL lo rechaza.
    await expect(
      dbA.transaction(async (trx) => {
        await trx.raw("SELECT set_config('ulexpress.fencing_token', ?, true)", [String(tokenA)]);
        await trx('audit_logs').insert(audit('stale-a'));
      }),
    ).rejects.toMatchObject({ code: 'UXF01' });
    // Y por la API del lease ni siquiera llega a la base.
    await expect(
      a.transaction((trx) => trx('audit_logs').insert(audit('stale-a2'))),
    ).rejects.toMatchObject({ code: 'NOT_LEASE_HOLDER' });

    // El principal vuelve a arrancar: no expropia mientras el respaldo renueve.
    a.start();
    await sleep(1000);
    expect(a.isHolder()).toBe(false);
    expect(b.isHolder()).toBe(true);
    await b.transaction((trx) => trx('audit_logs').insert(audit('ok-b')));

    // Traspaso ordenado: el respaldo suelta el lease y el principal lo toma con token mayor.
    await b.release();
    expect(await until(() => a.isHolder())).toBe(true);
    expect(BigInt(a.state().fencingToken!)).toBe(tokenB + 1n);

    const written = await admin('audit_logs')
      .where({ action: 'ESC18_FENCING_TEST' })
      .whereIn('entity_id', ['ok-a', 'sin-token', 'stale-a', 'stale-a2', 'ok-b'])
      .pluck('entity_id');
    expect(written.sort()).toEqual(['ok-a', 'ok-b']);
  }, 30000);
});
