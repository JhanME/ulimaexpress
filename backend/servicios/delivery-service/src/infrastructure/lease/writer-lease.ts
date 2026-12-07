import { Knex } from 'knex';
import { Logger, ServiceUnavailableError } from '@ulexpress/shared';

/** Transacción de escritura. En producción la provee WriterLease (fenced). */
export type WriteTx = <T>(fn: (trx: Knex.Transaction) => Promise<T>) => Promise<T>;

/** Transacción sin fencing: pruebas, migraciones y servicios sin lease. */
export const plainWriteTx =
  (db: Knex): WriteTx =>
  (fn) =>
    db.transaction(fn);

const FENCED_SQLSTATE = 'UXF01';

export function notLeaseHolderError(): ServiceUnavailableError {
  return new ServiceUnavailableError(
    'Esta instancia no es la escritora vigente. Reintenta en unos segundos.',
    'NOT_LEASE_HOLDER',
  );
}

export interface LeaseState {
  instanceId: string;
  holder: boolean;
  fencingToken: string | null;
  /** Último dueño visto en PostgreSQL (puede ser otra instancia). */
  leaseHolder: string | null;
  leaseToken: string | null;
  leaseExpiresAt: string | null;
}

/**
 * ADR 4.4 decisión 4: lease de escritor único en PostgreSQL con fencing token creciente.
 *
 * - Renueva cada `renewMs`. Adquiere si el lease venció (el standby espera además `takeoverGraceMs`
 *   para que el principal tenga prioridad). No hay expropiación: mientras el dueño renueve, nadie
 *   más escribe (aunque vuelva el principal).
 * - `transaction()` fija `ulexpress.fencing_token` en la transacción; el trigger
 *   `enforce_write_fence` la rechaza si el token ya no es el vigente.
 * - `release()` (apagado ordenado) hace vencer el lease para un traspaso inmediato.
 */
export class WriterLease {
  private token: string | null = null;
  private lastSeen: { holder: string | null; token: string | null; expiresAt: string | null } = {
    holder: null,
    token: null,
    expiresAt: null,
  };
  private localDeadline = 0;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private readonly db: Knex,
    private readonly logger: Logger,
    private readonly opts: {
      name: string;
      instanceId: string;
      ttlMs: number;
      renewMs: number;
      takeoverGraceMs: number;
      onAcquire: (token: string) => Promise<void> | void;
      onLose: (reason: string) => Promise<void> | void;
    },
  ) {}

  isHolder(): boolean {
    return this.token !== null && Date.now() < this.localDeadline;
  }

  state(): LeaseState {
    return {
      instanceId: this.opts.instanceId,
      holder: this.isHolder(),
      fencingToken: this.isHolder() ? this.token : null,
      leaseHolder: this.lastSeen.holder,
      leaseToken: this.lastSeen.token,
      leaseExpiresAt: this.lastSeen.expiresAt,
    };
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.opts.renewMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Transacción de escritura protegida por el fencing token vigente. */
  transaction: WriteTx = async (fn) => {
    const token = this.isHolder() ? this.token : null;
    if (!token) throw notLeaseHolderError();
    try {
      return await this.db.transaction(async (trx) => {
        await trx.raw("SELECT set_config('ulexpress.fencing_token', ?, true)", [token]);
        return fn(trx);
      });
    } catch (err) {
      if ((err as { code?: string }).code === FENCED_SQLSTATE) {
        this.logger.error('Write rejected by fencing token', {
          instance: this.opts.instanceId,
          token,
          detail: (err as Error).message,
        });
        await this.demote('fenced write');
        throw notLeaseHolderError();
      }
      throw err;
    }
  };

  /** Apagado ordenado: hace vencer el lease propio para que el otro lo tome de inmediato. */
  async release(): Promise<void> {
    await this.stop();
    const token = this.token;
    await this.demote('shutdown');
    if (!token) return;
    await this.db('service_leases')
      .where({ name: this.opts.name, holder: this.opts.instanceId, fencing_token: token })
      .update({ expires_at: this.db.fn.now(), updated_at: this.db.fn.now() })
      .catch(() => undefined);
    this.logger.info('Writer lease released', { instance: this.opts.instanceId, token });
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const startedAt = Date.now();
      const res = await this.db.raw(
        `UPDATE service_leases SET
            fencing_token = CASE WHEN holder = :me AND expires_at > clock_timestamp()
                                 THEN fencing_token ELSE fencing_token + 1 END,
            holder = :me,
            expires_at = clock_timestamp() + make_interval(secs => :ttl / 1000.0),
            updated_at = clock_timestamp()
          WHERE name = :name
            AND ((holder = :me AND expires_at > clock_timestamp())
                 OR expires_at <= clock_timestamp() - make_interval(secs => :grace / 1000.0))
          RETURNING fencing_token::text AS token`,
        {
          me: this.opts.instanceId,
          name: this.opts.name,
          ttl: this.opts.ttlMs,
          grace: this.opts.takeoverGraceMs,
        },
      );
      const row = res.rows[0] as { token: string } | undefined;
      if (row) {
        const acquired = this.token !== row.token;
        this.token = row.token;
        // Margen: la instancia deja de escribir antes de que el lease venza en PostgreSQL.
        this.localDeadline = startedAt + this.opts.ttlMs - this.opts.renewMs;
        if (acquired) {
          this.logger.info('Writer lease acquired', {
            instance: this.opts.instanceId,
            fencingToken: row.token,
          });
          await this.opts.onAcquire(row.token);
        }
      } else if (this.token) {
        await this.demote('lease held by another instance');
      }
      const seen = (
        await this.db.raw(
          `SELECT holder, fencing_token::text AS token, expires_at FROM service_leases WHERE name = ?`,
          [this.opts.name],
        )
      ).rows[0];
      if (seen) {
        this.lastSeen = {
          holder: seen.holder,
          token: seen.token,
          expiresAt: new Date(seen.expires_at).toISOString(),
        };
      }
    } catch (err) {
      this.logger.warn('Writer lease renewal failed', {
        instance: this.opts.instanceId,
        error: err instanceof Error ? err.message : 'Unknown error',
      });
      if (this.token && Date.now() >= this.localDeadline) await this.demote('renewal failed');
    } finally {
      this.ticking = false;
    }
  }

  private async demote(reason: string): Promise<void> {
    if (!this.token) return;
    const token = this.token;
    this.token = null;
    this.localDeadline = 0;
    this.logger.warn('Writer lease lost', { instance: this.opts.instanceId, token, reason });
    await this.opts.onLose(reason);
  }
}
