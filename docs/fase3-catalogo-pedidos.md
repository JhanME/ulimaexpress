# Fase 3 — Catálogo y Pedidos

Estado: **flujo funcional base cerrado de extremo a extremo** (catálogo → carrito → checkout →
pago → cocina → reparto → OTP real → COMPLETADO). Feature Flags: fuera de alcance, por instrucción.

## Servicios

| Servicio | Puerto | Esquema / rol PG | Rutas públicas (gateway `:3001`, `/api/v1` canónico, `/api` alias) |
|---|---|---|---|
| catalog-service | 3004 | `esquema_catalogo` / `catalog_svc` | `/cafeterias`, `/categories`, `/products` |
| order-service | 3005 | `esquema_pedidos` / `order_svc` | `/cart`, `/orders`, `/delivery-points`, `/cafeterias/{id}/orders` |

`/internal/v1/*` (validate-batch, cafetería interna, verificación de OTP, usuario interno) **no** pasa por
el gateway: solo red Docker y JWT de servicio de 60 s con rol `SERVICE`.

Contratos: `contratos/apis/catalog-api.v1.yaml`, `contratos/apis/order-api.v1.yaml`,
`contratos/eventos/*.v1.json` (14 eventos; validados contra el outbox real con `npm run contracts:events`).

## Garantías principales

- **Precios**: céntimos enteros en BD, API y eventos; el cliente nunca envía precios. El checkout congela
  `unit_price_cents`; un cambio posterior de catálogo no altera el pedido (CHECK `total = subtotal + fees`).
- **Carrito de una cafetería**: `409 CART_DIFFERENT_CAFETERIA`; productos no vendibles `409 PRODUCT_UNAVAILABLE`.
- **Checkout idempotente** (`Idempotency-Key`): reintentos concurrentes → un solo pedido (201 + 200 replayed).
- **Pago**: `transaction_id` único + índice parcial "un APPROVED por pedido"; webhook HMAC-SHA256;
  5 webhooks concurrentes → 1 pago, 1 `order.paid`. Cobro que no puede aplicarse → `REFUND_REQUIRED` +
  `order.refund_requested`. Pasarela **falsa determinista** (el proveedor real sigue abierto).
- **Expiración**: barrido cada 30 s; `PENDIENTE_PAGO` vencido (7 min) → `EXPIRADO`, bajo lock de fila
  (carrera pago/cancelación/expiración: gana exactamente una transición).
- **OTP real**: 6 dígitos CSPRNG por pedido, hash SHA-256 con sal + copia AES-256-GCM solo para mostrar
  al comprador; uso único, bloqueo tras `OTP_MAX_ATTEMPTS`; nunca en logs ni eventos (verificado).
- **Integración con reparto**: `order.ready_for_delivery` → delivery-service crea entrega + oferta en una
  transacción con dedupe `inbox_events` (y una sola entrega no cancelada por pedido). `delivery.delivered`
  → order-service marca `COMPLETADO` (inbox idempotente).
- **Auditoría** y `order_status_history` / `product_price_history`: append-only por trigger.

## OTP de desarrollo 482913

`DevOtpValidatorAdapter` fue sustituido por `RestOrderOtpValidatorAdapter` (delivery → order-service).
`OtpValidatorWithDevFallback` usa `DEV_STATIC_OTP` **solo** si order-service responde `NOT_FOUND`
(entregas sembradas sin pedido real), y lo registra como `DEV ONLY`. Para pedidos reales 482913 es
rechazado (`400 INVALID_OTP`, verificado en vivo). `loadDeliveryEnv` aborta si `NODE_ENV=production`
y `DEV_STATIC_OTP` está definido. Si order-service no responde: `503 ORDER_SERVICE_UNAVAILABLE`
(no cuenta como intento fallido).

## Cómo reproducirlo

```bash
docker compose up -d --build user-service catalog-service order-service delivery-service api-gateway
docker compose restart api-gateway
npm run build && npm run lint && npm run test:unit && npm run test:integration
npm run smoke            # Fase 2
npm run demo:adr         # ADR aceptación exclusiva
npm run demo:phase3      # E2E Fase 3 (evidencia: docs/evidencia/e2e-phase3-20261202.txt)
npm run contracts:events # payloads reales del outbox vs JSON Schema
```

Usuarios de desarrollo (contraseña `Demo1234!`): `comprador@aloe.ulima.edu.pe` (STUDENT),
`encargado@ulima.edu.pe` (CAFETERIA_STAFF de `caf-central`), `repartidor@aloe…` / `repartidor2@aloe…` (COURIER).
Tokens de pago de prueba: cualquiera aprueba; `tok_declined` rechaza.

## Pendientes / límites conocidos

- Proveedor de pago real y conciliación de reembolsos (hoy solo se registra `SOLICITADO` + evento).
- Las pruebas de integración comparten la BD de desarrollo y reinician esquemas con `TRUNCATE`;
  catálogo restaura el estado sembrado al terminar. Conviene una BD de pruebas separada.
- `order.status_changed` incluye `paidAt`/`totalCents` solo cuando `toStatus = PAGADO` (documentado).
- Sin lint OpenAPI con Redocly (instalación bloqueada por la política de auto-mode); se verificó parseo,
  `$ref` y cobertura ruta-a-ruta con un script.
- Retención de claves de idempotencia e `inbox_events`: sin política aún.
