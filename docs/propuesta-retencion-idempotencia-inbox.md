# Propuesta — retención de `idempotency_keys` e `inbox_events`

Estado: **propuesta, no implementada**. Requiere aprobación (ADR) antes de activar el borrado.

## Contexto

| Tabla | Servicio | Para qué sirve | Crecimiento |
|---|---|---|---|
| `idempotency_keys` | delivery (`delivery-offer.accept`), order (checkout) | Reintentos con la misma `Idempotency-Key` devuelven el resultado anterior | 1 fila por aceptación/checkout con clave |
| `inbox_events` | delivery (`order.ready_for_delivery`, `user.courier_role_updated`), order (`delivery.delivered`) | Consumidor idempotente: un `eventId` se procesa una sola vez | 1 fila por evento consumido |

Ninguna de las dos es auditoría: `audit_logs`, `order_status_history` y `product_price_history` son
append-only y **quedan fuera** de esta propuesta.

## Propuesta

| Tabla | Retención | Justificación | Qué pasa si llega un duplicado después de purgar |
|---|---|---|---|
| `idempotency_keys` | **7 días** | Los reintentos de la app ocurren en segundos o minutos (timeout de 15 s); 7 días cubre una app que estuvo sin red. | **accept**: la oferta ya está ACCEPTED → `409 OFFER_ALREADY_ASSIGNED` (sin doble asignación). **checkout**: el carrito se vació → `409 CART_EMPTY` (sin pedido duplicado). |
| `inbox_events` | **30 días** | Debe superar la ventana de reentrega del broker y el reprocesamiento manual de la DLQ. | `order.ready_for_delivery`: la guarda "una entrega no cancelada por pedido" evita duplicados. `delivery.delivered`: la transición condicional falla y el mensaje va a la DLQ (sin cambios). `user.courier_role_updated`: **ver requisito**. |

### Requisito previo antes de purgar `inbox_events`

`user.courier_role_updated` no tiene una guarda natural: un evento viejo reentregado después de la
purga podría reactivar a un repartidor deshabilitado. Antes de activar la retención hay que guardar en
`couriers` el `occurredAt` del último evento aplicado e ignorar los que sean más antiguos.

### Mecanismo (sin infraestructura nueva)

- Barrido dentro de cada servicio (`setInterval`, igual que la expiración de ofertas y pedidos), una
  vez al día y en lotes: `DELETE ... WHERE ctid IN (SELECT ctid FROM t WHERE created_at/processed_at < now() - interval 'N days' LIMIT 5000)`.
- Índice en `created_at` (`idempotency_keys`) y `processed_at` (`inbox_events`) mediante una migración.
- Plazos configurables por variable de entorno (`IDEMPOTENCY_RETENTION_DAYS`, `INBOX_RETENTION_DAYS`).
- Log y métrica con el número de filas borradas; sin auditoría por fila, porque no son datos de negocio.

No se propone `pg_cron`, Redis ni otro componente: eso requeriría su propio ADR.
