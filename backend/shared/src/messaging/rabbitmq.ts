import amqp from 'amqplib';
import { Logger } from '../logging/logger';
import { EventEnvelope, eventEnvelopeSchema } from './event-envelope';

export class RabbitMqClient {
  private connection: amqp.ChannelModel | null = null;
  private channel: amqp.ConfirmChannel | null = null;

  constructor(
    private readonly url: string,
    private readonly exchange: string,
    private readonly logger: Logger,
  ) {}

  async connect(): Promise<void> {
    if (this.channel) return;
    const conn = await amqp.connect(this.url);
    conn.on('error', (err) => {
      this.logger.error('RabbitMQ connection error', { error: err.message });
    });
    conn.on('close', () => {
      this.connection = null;
      this.channel = null;
    });
    const ch = await conn.createConfirmChannel();
    await ch.assertExchange(this.exchange, 'topic', { durable: true });
    this.connection = conn;
    this.channel = ch;
  }

  isConnected(): boolean {
    return this.connection !== null && this.channel !== null;
  }

  async publish(routingKey: string, envelope: EventEnvelope): Promise<void> {
    if (!this.channel) {
      await this.connect();
    }
    const ch = this.channel;
    if (!ch) {
      throw new Error('RabbitMQ channel unavailable');
    }

    const parsed = eventEnvelopeSchema.parse(envelope);
    const payload = Buffer.from(JSON.stringify(parsed), 'utf-8');

    await new Promise<void>((resolve, reject) => {
      ch.publish(
        this.exchange,
        routingKey,
        payload,
        {
          persistent: true,
          contentType: 'application/json',
          messageId: parsed.eventId,
          correlationId: parsed.correlationId,
        },
        (err) => {
          if (err) reject(err);
          else resolve();
        },
      );
    });
  }

  async close(): Promise<void> {
    try {
      await this.channel?.close();
    } catch {
      // ignore close errors
    }
    try {
      await this.connection?.close();
    } catch {
      // ignore close errors
    }
    this.channel = null;
    this.connection = null;
  }
}

export interface ConsumeOptions {
  queue: string;
  bindingKeys: string[];
  prefetch?: number;
  /** Reintentos antes de enviar a la DLQ (<queue>.dlq). */
  maxRetries?: number;
}

/**
 * Consumidor RabbitMQ con ack después del procesamiento, reintentos limitados y DLQ.
 * El handler debe ser idempotente (deduplicar por eventId con una tabla inbox).
 */
export async function startConsumer(
  url: string,
  exchange: string,
  logger: Logger,
  options: ConsumeOptions,
  handler: (envelope: EventEnvelope) => Promise<void>,
): Promise<() => Promise<void>> {
  const conn = await amqp.connect(url);
  const ch = await conn.createChannel();
  await ch.assertExchange(exchange, 'topic', { durable: true });
  const dlq = `${options.queue}.dlq`;
  await ch.assertQueue(dlq, { durable: true });
  await ch.assertQueue(options.queue, { durable: true });
  for (const key of options.bindingKeys) {
    await ch.bindQueue(options.queue, exchange, key);
  }
  await ch.prefetch(options.prefetch ?? 10);
  const maxRetries = options.maxRetries ?? 3;

  await ch.consume(options.queue, (msg) => {
    if (!msg) return;
    void (async () => {
      const retries = Number(msg.properties.headers?.['x-retries'] ?? 0);
      try {
        const parsed = eventEnvelopeSchema.parse(JSON.parse(msg.content.toString('utf-8')));
        await handler(parsed as EventEnvelope);
        ch.ack(msg);
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'Unknown error';
        if (retries + 1 >= maxRetries) {
          ch.sendToQueue(dlq, msg.content, {
            persistent: true,
            headers: { ...msg.properties.headers, 'x-retries': retries + 1, 'x-error': reason },
          });
          logger.error('Event moved to DLQ', { queue: options.queue, retries: retries + 1 });
        } else {
          ch.sendToQueue(options.queue, msg.content, {
            persistent: true,
            headers: { ...msg.properties.headers, 'x-retries': retries + 1 },
          });
          logger.warn('Event processing failed; requeued', {
            queue: options.queue,
            retries: retries + 1,
          });
        }
        ch.ack(msg);
      }
    })();
  });

  return async () => {
    try {
      await ch.close();
      await conn.close();
    } catch {
      // ignore
    }
  };
}
