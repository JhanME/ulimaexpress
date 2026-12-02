# ADR funcional — Aceptación exclusiva de una oferta de entrega

> Guía de exposición: comandos reproducibles y evidencia real capturada el 2026-12-02.
> Servicio: `delivery-service` (Reparto y Seguimiento). Contrato: `contratos/apis/delivery-api.v1.yaml` v1.1.0.

## Problema

Una misma oferta se muestra a varios repartidores DISPONIBLES. Si dos la aceptan casi a la vez, el
sistema no puede asignar el pedido dos veces, dejar a dos repartidores OCUPADOS, ni publicar dos
eventos `delivery.assigned`. Los reintentos de red de Flutter no deben producir efectos duplicados.

## Decisión

Resolver la exclusividad **en PostgreSQL**, sin Redis ni locks distribuidos (Redis no está aprobado,
4.6.7):

| Mecanismo | Dónde | Qué garantiza |
|---|---|---|
| `SELECT … FOR UPDATE` sobre `delivery_offers` | `KnexOfferRepository.acceptInTransaction` | Serializa a los repartidores que compiten por la misma oferta. |
| UPDATE condicional `status='BUSCANDO_REPARTIDOR' AND courier_id IS NULL` | idem | Solo una transacción puede transicionar la entrega. |
| Índices únicos parciales `uq_deliveries_active_order` / `uq_deliveries_active_courier` | migración 001 | Defensa en profundidad: máximo una entrega activa por pedido y por repartidor. |
| Una sola transacción para entrega + oferta + repartidor OCUPADO + evento + auditoría + outbox | idem | Atomicidad: o todo o nada. |
| Transactional Outbox (`outbox_events`) + `OutboxDispatcher` | shared | Exactamente un evento `delivery.assigned` por asignación confirmada. |
| `Idempotency-Key` (opcional) + tabla `idempotency_keys`, consultada **después** del bloqueo | migración 002 | Un reintento con la misma clave devuelve el resultado anterior, incluso si llega concurrente. |
| Trigger `forbid_audit_mutation` en `audit_logs` | migración 002 | Auditoría append-only: PostgreSQL rechaza UPDATE/DELETE. |
| Auditoría del intento perdedor fuera de la transacción revertida | repositorio | Trazabilidad de los 409 (`DELIVERY_OFFER_ACCEPT_REJECTED`). |

Respuestas: ganador `200` (Delivery `ASIGNADO`); perdedor `409 OFFER_ALREADY_ASSIGNED`. Otros 409:
`OFFER_EXPIRED`, `COURIER_HAS_ACTIVE_DELIVERY`, `COURIER_NOT_AVAILABLE`, `COURIER_NOT_ELIGIBLE`.
Misma clave usada para otra oferta: `422 IDEMPOTENCY_KEY_REUSED`.

## Cómo reproducirlo

```bash
# 1. Levantar/reconstruir (el gateway nginx es el servicio "api-gateway")
docker compose up -d --build user-service catalog-service order-service delivery-service api-gateway
docker compose restart api-gateway   # nginx monta la config como volumen: recargar tras cambiarla

# 2. Calidad
npm run build
npm run lint
npm run test:unit
npm run test:integration     # PostgreSQL real; reinicia esquema_reparto con TRUNCATE

# 3. Smoke HTTP de Fase 2 (cuenta única, roles[], courierEnabled, solicitud/aprobación COURIER,
#    GET /couriers/me, PATCH availability, alias /api)
npm run smoke

# 4. Demo del ADR: datos nuevos por ejecución, carrera 200/409, verificación PostgreSQL/outbox/RabbitMQ
npm run demo:adr
```

`demo:adr` prepara datos reproducibles en cada ejecución (IDs con marca de tiempo): libera a
`courier-001`/`courier-002` de entregas activas anteriores (las marca `CANCELADO`), los deja
`DISPONIBLE` vía API, y crea una entrega `BUSCANDO_REPARTIDOR` y una oferta `PENDING` compartida.
La auditoría previa **no** se borra. La evidencia JSON queda en `docs/evidencia/adr-accept-race-<run>.json`.
Re-ejecutado con los 4 servicios de Fase 3 levantados: run `20261202174127`, todas las verificaciones OK.
La misma carrera 200/409 se reproduce sobre un **pedido real** en `npm run demo:phase3`.

### Petición manual (para mostrar en vivo)

```bash
TOKEN=$(curl -s localhost:3001/api/v1/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"repartidor@aloe.ulima.edu.pe","password":"Demo1234!"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).accessToken')
curl -i -X POST localhost:3001/api/v1/delivery-offers/<offerId>/accept \
  -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: demo-accept-0001'
```

## Evidencia capturada (run `20261202171712`)

Carrera (dos `POST /api/v1/delivery-offers/offer-adr-20261202171712/accept` simultáneos vía gateway, 25 ms):

```
repartidor 1 -> HTTP 200 {"id":"delivery-adr-20261202171712","courierId":"courier-001","status":"ASIGNADO",...}
repartidor 2 -> HTTP 409 {"code":"OFFER_ALREADY_ASSIGNED","message":"Otro repartidor acepto esta oportunidad primero.","traceId":"0c256637-..."}
```

Reintentos:

```
ganador, misma Idempotency-Key  -> 200, Idempotent-Replayed: true, cuerpo idéntico
perdedor, misma Idempotency-Key -> 409 OFFER_ALREADY_ASSIGNED (los fallos no se memorizan)
```

PostgreSQL (`esquema_reparto`, consultado como `delivery_svc`):

```
asignaciones activas del pedido : delivery-adr-20261202171712 | ASIGNADO | courier-001   (1 fila)
repartidores                    : courier-001 | OCUPADO | delivery-adr-20261202171712
                                  courier-002 | DISPONIBLE |
oferta                          : ACCEPTED | courier-001
audit_logs                      : 26 ADR_DEMO_SETUP
                                  27 DELIVERY_ASSIGNED               usr-courier-001
                                  28 DELIVERY_OFFER_ACCEPT_REJECTED  usr-courier-002
                                  29 DELIVERY_OFFER_ACCEPT_REPLAYED  usr-courier-001
                                  30 DELIVERY_OFFER_ACCEPT_REJECTED  usr-courier-002 (reintento del perdedor)
UPDATE audit_logs ...           : ERROR: audit_logs es append-only: UPDATE no permitido
DELETE FROM audit_logs ...      : ERROR: audit_logs es append-only: DELETE no permitido
outbox_events                   : 7eea88be-... | delivery.assigned | PUBLISHED | attempts 0   (1 fila)
idempotency_keys                : usr-courier-001 | adr-20261202171712-courier-001 | offer-adr-... | 200 (1 fila)
RabbitMQ (cola de observación)  : 1 mensaje delivery.assigned, eventId 7eea88be-...
```

Pruebas automáticas equivalentes: `backend/servicios/delivery-service/test/integration/delivery.concurrency.spec.ts`
(carrera 200/409 e invariantes, append-only, 3 reintentos concurrentes con la misma clave, 422 por
reutilización de clave, 409 `COURIER_NOT_AVAILABLE`).

## Consecuencias y límites

- La exclusividad depende de una sola instancia PostgreSQL por servicio (ya decidido); no requiere Redis.
- `Idempotency-Key` es **opcional** para no romper el cliente Flutter actual; se recomienda enviarla.
  Sin clave, un reintento tras un 200 perdido recibe `409 OFFER_ALREADY_ASSIGNED`.
- Las claves de idempotencia no expiran todavía (pendiente: política de retención).
- El trigger append-only no bloquea `TRUNCATE`; las pruebas de integración lo usan solo en la base
  separada `ulexpress_test`. En producción el rol de servicio no debería poseer la tabla (pendiente al definir despliegue).
- Tras aprobar el rol COURIER, el usuario debe volver a iniciar sesión para que el JWT incluya el rol.
  Al retirarlo se revocan sus sesiones y delivery-service deshabilita el perfil (ver `docs/fase3-catalogo-pedidos.md`).
- El listado `GET /delivery-offers` (PENDING vigentes por defecto) es una vista: no reemplaza las
  validaciones de `accept`, que siguen bajo bloqueo de fila (incluye `OFFER_EXPIRED` y `OFFER_REJECTED_BY_COURIER`).
- Feature Flags: fuera de alcance en esta iteración, por instrucción.
