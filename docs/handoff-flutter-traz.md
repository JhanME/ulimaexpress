# Handoff para Flutter: Trazabilidad del seguimiento (ESC-REP-TRAZ-01, T-REP-06)

**Cambio compatible** (OpenAPI delivery 1.3.0). Mismo endpoint, misma autorización y mismos campos.
Cada evento de `GET /api/v1/deliveries/{deliveryId}/tracking` trae un campo nuevo:
`actorLabel` (string o `null`).

Desplegado en la EC2 (`http://18.220.121.36:3001`) el 2026-12-10, commit `f1fc998`.

## `actorLabel`

| Valor | Cuándo |
|---|---|
| `"Tú (repartidor)"` | El evento lo registró el repartidor que está consultando. |
| `"Repartidor asignado"` | Lo registró el repartidor asignado en ese momento y consulta otro usuario autorizado (comprador, ADMIN, SUPPORT). |
| `"Sistema"` | Evento automático de origen identificado (p. ej. la entrega se creó al quedar el pedido listo). |
| `null` | El evento no tiene actor verificable (eventos anteriores a este cambio). |

- Nunca trae IDs, correos ni nombres.
- La app no debe tratar `null` como error. Sugerencia: no mostrar la línea del actor.
- Mostrar `occurredAt` (ISO 8601 en UTC, con milisegundos) en hora local.
- Cada cambio de estado agrega **un** evento en la misma transacción que actualiza la entrega
  (T-REP-06). Tras «Iniciar traslado» aparece un único evento `EN_CAMINO` y se conservan los
  anteriores.

## Ejemplos reales (EC2, 2026-12-10)

Antes de iniciar el traslado (repartidor `alex@aloe.ulima.edu.pe`, entrega de prueba en RECOGIDO,
`X-Delivery-Instance: delivery-primary`):

```json
{
  "deliveryId": "delivery-4f114ea8-43bf-40a2-9e90-62370a1cd30b",
  "status": "RECOGIDO",
  "estimatedArrivalAt": "2026-12-10T17:12:46.327Z",
  "courierLocation": null,
  "events": [
    { "status": "BUSCANDO_REPARTIDOR", "occurredAt": "2026-12-10T17:06:46.118Z", "label": "Buscando repartidor", "actorLabel": "Sistema" },
    { "status": "ASIGNADO", "occurredAt": "2026-12-10T17:06:46.327Z", "label": "Repartidor asignado", "actorLabel": "Tú (repartidor)" },
    { "status": "RECOGIDO", "occurredAt": "2026-12-10T17:06:46.340Z", "label": "Pedido recogido", "actorLabel": "Tú (repartidor)" }
  ]
}
```

Después de `PATCH …/start` (otra entrega de la verificación en la EC2), vista del repartidor:

```json
{
  "deliveryId": "delivery-ca66f5e2-8d88-4329-aa11-69d489a1613c",
  "status": "EN_CAMINO",
  "estimatedArrivalAt": "2026-12-10T17:12:34.455Z",
  "courierLocation": null,
  "events": [
    { "status": "BUSCANDO_REPARTIDOR", "occurredAt": "2026-12-10T17:06:34.131Z", "label": "Buscando repartidor", "actorLabel": "Sistema" },
    { "status": "ASIGNADO", "occurredAt": "2026-12-10T17:06:34.455Z", "label": "Repartidor asignado", "actorLabel": "Tú (repartidor)" },
    { "status": "RECOGIDO", "occurredAt": "2026-12-10T17:06:34.471Z", "label": "Pedido recogido", "actorLabel": "Tú (repartidor)" },
    { "status": "EN_CAMINO", "occurredAt": "2026-12-10T17:06:34.492Z", "label": "Pedido en camino", "actorLabel": "Tú (repartidor)" }
  ]
}
```

La misma entrega vista por el comprador (`carlos@aloe.ulima.edu.pe`): idéntica, salvo `actorLabel`
`"Repartidor asignado"` en los tres eventos del repartidor (`"Sistema"` en el primero).

Entrega antigua (evento creado antes del cambio): `["BUSCANDO_REPARTIDOR", null]`, y el resto con su
etiqueta.

## Ensayo en el celular

- `API_BASE_URL=http://18.220.121.36:3001`, el mismo gateway de siempre.
- Repartidor `alex@aloe.ulima.edu.pe` / `Demo1234!`. Entrega en RECOGIDO:
  `delivery-4f114ea8-43bf-40a2-9e90-62370a1cd30b`.
- Pulsar «Iniciar traslado» y volver a consultar el seguimiento: debe aparecer un único evento
  `EN_CAMINO` con `actorLabel: "Tú (repartidor)"` y su `occurredAt`; los tres anteriores no
  cambian. Con la cuenta del comprador, el mismo evento dice `"Repartidor asignado"`.
- Para otra entrega en RECOGIDO, backend ejecuta en la EC2
  `node scripts/demo/esc18-flutter.mjs preparar`.

Verificado en la EC2 con la base de datos: la entrega queda en `EN_CAMINO` y su evento tiene
`occurred_at` igual a `updated_at` (misma transacción), `actor_id` no nulo y un solo `EN_CAMINO`. Un
segundo `PATCH …/start` responde `409 INVALID_DELIVERY_TRANSITION` sin agregar eventos.
