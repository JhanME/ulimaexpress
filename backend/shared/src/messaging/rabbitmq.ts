import amqp from 'amqplib';
import { Logger } from '../logging/logger';
import { EventEnvelope, eventEnvelopeSchema } from './event-envelope';

export class RabbitMqClient {
  private connection: amqp.ChannelModel | null = null;
  private channel: amqp.ConfirmChannel | null = null;
  /** Conexión en curso: llamadas simultáneas (outbox y health check) comparten un solo intento. */
  private connecting: Promise<void> | null = null;

  constructor(
    private readonly url: string,
    private readonly exchange: string,
    private readonly logger: Logger,
  ) {}

  async connect(): Promise<void> {
    if (this.channel) return;
    this.connecting ??= this.open().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async open(): Promise<void> {
    const conn = await amqp.connect(this.url);
    conn.on('error', (err) => {
      this.logger.error('RabbitMQ connection error', { error: err.message });
    });
    conn.on('close', () => {
      this.connection = null;
      this.channel = null;
    });
    try {
      const ch = await conn.createConfirmChannel();
      await ch.assertExchange(this.exchange, 'topic', { durable: true });
      this.connection = conn;
      this.channel = ch;
    } catch (err) {
      await conn.close().catch(() => undefined);
      throw err;
    }
  }

  isConnected(): boolean {
    return this.connection !== null && this.channel !== null;
  }

  /**
   * Para /health/ready: si no hay conexión, intenta abrirla en vez de solo informarlo. Así un
   * servicio que arrancó antes que RabbitMQ (p. ej. al reiniciar la máquina) vuelve a estar listo
   * solo, sin esperar a publicar un evento ni a que alguien lo reinicie. No lanza.
   */
  async ensureConnected(): Promise<boolean> {
    if (this.isConnected()) return true;
    try {
      await this.connect();
    } catch (err) {
      this.logger.warn('RabbitMQ still unavailable', {
        error: err instanceof Error ? err.message : 'Unknown error',
      });
    }
    return this.isConnected();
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
  /** Se invoca si la conexión se cierra sin que se haya llamado a la función de parada. */
  onConnectionLost?: () => void;
}

/**
 * Igual que startConsumer, pero no se rinde: si RabbitMQ no está disponible al arrancar (p. ej. el
 * contenedor aún no acepta conexiones) reintenta cada `retryMs`, y si la conexión se pierde después
 * vuelve a conectarse. Sin esto, un servicio que arranca antes que RabbitMQ nunca crea su cola y los
 * eventos publicados se descartan.
 */
export function startConsumerWithRetry(
  url: string,
  exchange: string,
  logger: Logger,
  options: ConsumeOptions,
  handler: (envelope: EventEnvelope) => Promise<void>,
  retryMs = 5000,
): () => Promise<void> {
  let stopped = false;
  let stopCurrent: (() => Promise<void>) | null = null;
  let timer: NodeJS.Timeout | null = null;

  const schedule = (): void => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void attempt();
    }, retryMs);
  };

  const attempt = async (): Promise<void> => {
    if (stopped) return;
    try {
      const stop = await startConsumer(
        url,
        exchange,
        logger,
        {
          ...options,
          onConnectionLost: () => {
            stopCurrent = null;
            if (stopped) return;
            logger.warn('Consumer connection lost; reconnecting', { queue: options.queue });
            schedule();
          },
        },
        handler,
      );
      if (stopped) {
        await stop();
        return;
      }
      stopCurrent = stop;
      logger.info('Consumer started', { queue: options.queue });
    } catch (err) {
      logger.warn('Consumer not started; retrying', {
        queue: options.queue,
        retryInMs: retryMs,
        error: err instanceof Error ? err.message : 'Unknown error',
      });
      schedule();
    }
  };

  void attempt();

  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    await stopCurrent?.();
    stopCurrent = null;
  };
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
  let closing = false;
  conn.on('error', (err) => {
    logger.error('RabbitMQ consumer connection error', {
      queue: options.queue,
      error: err.message,
    });
  });
  conn.on('close', () => {
    if (!closing) options.onConnectionLost?.();
  });
  const dlq = `${options.queue}.dlq`;
  let ch: amqp.Channel;
  try {
    ch = await conn.createChannel();
    await ch.assertExchange(exchange, 'topic', { durable: true });
    await ch.assertQueue(dlq, { durable: true });
    await ch.assertQueue(options.queue, { durable: true });
    for (const key of options.bindingKeys) {
      await ch.bindQueue(options.queue, exchange, key);
    }
    await ch.prefetch(options.prefetch ?? 10);
  } catch (err) {
    closing = true;
    await conn.close().catch(() => undefined);
    throw err;
  }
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
    closing = true;
    try {
      await ch.close();
      await conn.close();
    } catch {
      // ignore
    }
  };
}
