import { Knex } from 'knex';
import { Logger } from '../logging/logger';
import { createEventEnvelope, EventEnvelope } from './event-envelope';
import { RabbitMqClient } from './rabbitmq';

export interface OutboxRecordInput {
  eventType: string;
  eventVersion?: number;
  correlationId?: string;
  producer: string;
  payload: Record<string, unknown>;
}

/**
 * Inserta un evento en la tabla outbox dentro de la misma transacción de negocio.
 */
export async function insertOutboxEvent(
  trx: Knex.Transaction,
  input: OutboxRecordInput,
): Promise<EventEnvelope> {
  const envelope = createEventEnvelope({
    eventType: input.eventType,
    eventVersion: input.eventVersion ?? 1,
    correlationId: input.correlationId,
    producer: input.producer,
    data: input.payload,
  });

  await trx('outbox_events').insert({
    id: envelope.eventId,
    event_type: envelope.eventType,
    event_version: envelope.eventVersion,
    correlation_id: envelope.correlationId,
    producer: envelope.producer,
    payload: JSON.stringify(envelope),
    status: 'PENDING',
    attempts: 0,
    created_at: new Date(),
  });

  return envelope;
}

/**
 * Publicador periódico de eventos pendientes en outbox_events hacia RabbitMQ.
 */
export class OutboxDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: Knex,
    private readonly rabbit: RabbitMqClient,
    private readonly logger: Logger,
    private readonly intervalMs = 2000,
    /**
     * Transacción para marcar eventos. delivery-service la usa con fencing (ESC-18): si la instancia
     * perdió el lease, el evento queda PENDING y lo publica el nuevo dueño; el duplicado eventual
     * lo absorbe la deduplicación por eventId de los consumidores (inbox).
     */
    private readonly writeTx: <T>(fn: (trx: Knex.Transaction) => Promise<T>) => Promise<T> = (fn) =>
      this.db.transaction(fn),
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flushOnce();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async flushOnce(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let publishedCount = 0;

    try {
      const pending = await this.db('outbox_events')
        .where({ status: 'PENDING' })
        .orderBy('created_at', 'asc')
        .limit(20);

      for (const row of pending) {
        try {
          const envelope =
            typeof row.payload === 'string'
              ? (JSON.parse(row.payload) as EventEnvelope)
              : (row.payload as EventEnvelope);

          await this.rabbit.publish(row.event_type, envelope);
          await this.writeTx((trx) =>
            trx('outbox_events').where({ id: row.id }).update({
              status: 'PUBLISHED',
              published_at: new Date(),
            }),
          );
          publishedCount += 1;
        } catch (err) {
          await this.writeTx((trx) =>
            trx('outbox_events')
              .where({ id: row.id })
              .increment('attempts', 1)
              .update({
                last_error: err instanceof Error ? err.message : 'Unknown publish error',
              }),
          ).catch(() => undefined);
          this.logger.warn('Outbox publish failed; will retry', { eventId: row.id });
        }
      }
    } catch (err) {
      this.logger.warn('Outbox polling error', {
        error: err instanceof Error ? err.message : 'Unknown error',
      });
    } finally {
      this.running = false;
    }

    return publishedCount;
  }
}
