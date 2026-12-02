import crypto from 'crypto';
import { z } from 'zod';

export const eventEnvelopeSchema = z.object({
  eventId: z.string().uuid(),
  eventType: z.string().min(1),
  eventVersion: z.number().int().positive(),
  occurredAt: z.string().datetime({ offset: true }),
  correlationId: z.string().min(1),
  producer: z.string().min(1),
  data: z.record(z.unknown()),
});

export type EventEnvelope<TData extends Record<string, unknown> = Record<string, unknown>> = {
  eventId: string;
  eventType: string;
  eventVersion: number;
  occurredAt: string;
  correlationId: string;
  producer: string;
  data: TData;
};

export function createEventEnvelope<TData extends Record<string, unknown>>(params: {
  eventType: string;
  eventVersion?: number;
  correlationId?: string;
  producer: string;
  data: TData;
}): EventEnvelope<TData> {
  return {
    eventId: crypto.randomUUID(),
    eventType: params.eventType,
    eventVersion: params.eventVersion ?? 1,
    occurredAt: new Date().toISOString(),
    correlationId: params.correlationId ?? crypto.randomUUID(),
    producer: params.producer,
    data: params.data,
  };
}
