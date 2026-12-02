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

## Bandeja de ofertas (delivery-api 1.2.0)

- `GET /api/v1/delivery-offers` sin parámetro = `PENDING` **vigentes**: `expires_at > now()`, sin asignar
  y no rechazadas por ese repartidor. ACCEPTED/REJECTED/EXPIRED/INVALIDATED nunca aparecen como disponibles.
- Rechazar es **por repartidor** (`delivery_offer_rejections`): la oferta sigue disponible para los demás.
- Un barrido cada 30 s marca `EXPIRED` las PENDING vencidas (UPDATE condicional + auditoría).
- `accept` revalida todo bajo bloqueo de fila: `OFFER_ALREADY_ASSIGNED`, `OFFER_EXPIRED`,
  `OFFER_NOT_AVAILABLE`, `OFFER_REJECTED_BY_COURIER` (409). El listado no sustituye al ADR.

## Cambio de rol COURIER y JWT

El JWT lleva los roles del momento del login y dura 1 h (`JWT_EXPIRES_IN_SECONDS`).
- **Conceder** COURIER: el token actual no lo incluye; el usuario debe **volver a iniciar sesión**.
- **Retirar** COURIER: user-service revoca en la misma transacción todas las sesiones activas (401 en
  user-service) y emite `user.courier_role_updated`. delivery-service lo consume y deshabilita el perfil
  del repartidor (`403` en bandeja y `accept`), porque delivery-service no consulta la revocación de
  sesiones. Una entrega ya en curso no se interrumpe.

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
npm run demo:prepare-offer       # oferta PENDING lista para la demo manual (no la acepta)
npm run demo:smoke-encargado     # smoke de la guía PowerShell + cadena completa
```

Guía de la demo manual (celular / PC / emulador): [`docs/demo-manual.md`](demo-manual.md).

Las pruebas de integración usan la base **`ulexpress_test`** (`npm run db:test:init`, se ejecuta
automáticamente antes de `test:integration`); nunca reinician la base de la demo (`ulexpress`).

Usuarios de desarrollo (contraseña `Demo1234!`): `comprador@aloe.ulima.edu.pe` (STUDENT),
`encargado@ulima.edu.pe` (CAFETERIA_STAFF de `caf-central`), `repartidor@aloe…` / `repartidor2@aloe…` (COURIER).
Tokens de pago de prueba: cualquiera aprueba; `tok_declined` rechaza.

## Pendientes / límites conocidos

- Proveedor de pago real y conciliación de reembolsos (hoy solo se registra `SOLICITADO` + evento).
- `order.status_changed` incluye `paidAt`/`totalCents` solo cuando `toStatus = PAGADO` (documentado).
- Sin lint OpenAPI con Redocly (instalación bloqueada por la política de auto-mode); se verificó parseo,
  `$ref` y cobertura ruta-a-ruta con un script.
- Retención de claves de idempotencia e `inbox_events`: propuesta en
  [`propuesta-retencion-idempotencia-inbox.md`](propuesta-retencion-idempotencia-inbox.md) (pendiente de aprobación).
- Una oferta que vence sin repartidor deja la entrega en `BUSCANDO_REPARTIDOR` y el pedido en
  `LISTO_PARA_REPARTO`: todavía no se re-oferta ni se notifica a order-service. Lo mismo tras un abandono.
- Feature Flags: no implementados (por instrucción). Proveedor de pago real: requiere ADR.
