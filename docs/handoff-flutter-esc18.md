# Handoff para el agente de Flutter: ESC-18 (respaldo de reparto con lectura y escritura)

**No hay cambios de contrato.** Las rutas, los cuerpos y los códigos de éxito son los mismos. Lo
nuevo es que, si cae la instancia principal, **las escrituras también siguen funcionando** (las
atiende el respaldo) tras unos segundos de errores transitorios.

## URL y rutas

- Gateway: `API_BASE_URL=http://<IP-ESTATICA-EC2>:3001` (EC2 actual: `http://18.220.121.36:3001`, con
  ESC-18 desplegado el 2026-12-07). En local: `http://10.0.2.2:3001` (emulador).
- Seguimiento: `GET /api/v1/deliveries/{deliveryId}/tracking` con Bearer.
- Detalle: `GET /api/v1/deliveries/{deliveryId}`.
- Avance: `PATCH /api/v1/deliveries/{id}/pickup`, `PATCH /api/v1/deliveries/{id}/start` y
  `POST /api/v1/deliveries/{id}/confirmation`.

## Contrato vigente de `/tracking` (200)

`actorLabel` (desde 1.3.0): ver `docs/handoff-flutter-traz.md`.

```json
{
  "deliveryId": "delivery-…",
  "status": "EN_CAMINO",
  "estimatedArrivalAt": "…",
  "courierLocation": null,
  "events": [
    { "status": "BUSCANDO_REPARTIDOR", "occurredAt": "…", "label": "Buscando repartidor", "actorLabel": "Sistema" },
    { "status": "ASIGNADO", "occurredAt": "…", "label": "Repartidor asignado", "actorLabel": "Tú (repartidor)" },
    { "status": "RECOGIDO", "occurredAt": "…", "label": "Pedido recogido", "actorLabel": "Tú (repartidor)" },
    { "status": "EN_CAMINO", "occurredAt": "…", "label": "Pedido en camino", "actorLabel": "Tú (repartidor)" }
  ]
}
```

`PATCH …/start` devuelve 200 con la entrega `{ id, orderId, courierId, status, pickup, dropoff,
assignedAt, updatedAt }`. Los errores siguen el formato `{ code, message, traceId }`.
`X-Delivery-Instance` (`delivery-primary` o `delivery-backup`) no cambia la lógica de la app: el flujo
funciona igual con cualquiera de las dos. Para la demostración, la app la **muestra** (ver abajo).

## Demostración en el celular (Android contra la EC2)

La evidencia se muestra en el celular y la terminal solo provoca y revierte la caída.

- **URL exacta:** `API_BASE_URL=http://18.220.121.36:3001`, la misma antes, durante y después de la
  caída. No apuntar a otra IP ni a un puerto de servicio.
- **Entrega:** el `deliveryId` que entrega backend al preparar el ensayo (queda en `RECOGIDO`).
  Comprador `carlos@aloe.ulima.edu.pe`, repartidor `alex@aloe.ulima.edu.pe`, contraseña `Demo1234!`.
- **Cabecera:** leer `x-delivery-instance` de cada respuesta de `GET …/deliveries/{id}/tracking` (y
  de `GET …/deliveries/{id}`) y mostrarla en pantalla, por ejemplo como una etiqueta
  «Atendido por: delivery-primary / delivery-backup» que se actualiza en cada sondeo (cada 1–2 s
  durante la demo). En `package:http` va en `response.headers['x-delivery-instance']` y en Dio en
  `response.headers.value('x-delivery-instance')` (el nombre llega en minúsculas).
- **Sin cabecera:** los 502/504 de nginx no la traen. Mostrar «reintentando», no «sin instancia».
- **«Iniciar traslado»:** `PATCH …/start` una sola vez por pulsación. Ante 502/504/timeout, hacer
  `GET /deliveries/{id}` y repetir solo si sigue en `RECOGIDO`. Un `409 INVALID_DELIVERY_TRANSITION`
  significa que ya se aplicó: refrescar, no es un error. Mostrar también la cabecera de la respuesta
  del PATCH: debe decir `delivery-backup`.
- **Android y HTTP:** el gateway es `http://` (sin TLS). Un build release de Android bloquea el
  tráfico en claro: hace falta `android:usesCleartextTraffic="true"` o un `network_security_config`
  que permita `18.220.121.36`. En debug suele estar permitido.

## Errores transitorios observados en la caída del principal (pruebas locales)

| Petición | Qué pasa | Qué hacer en la app |
|---|---|---|
| `GET …/tracking`, `GET /deliveries/{id}`, `GET /health` | Siguen en 200. El primero tras la caída tarda ~1 s más. | Timeout de cliente ≥ 10 s. |
| `PATCH`/`POST` de reparto en los primeros ~3 s (hasta ~9 s si la caída es abrupta) | **502** y a veces **504**, con cuerpo **HTML de nginx (no JSON)**. | Mostrar "reintentando" y no fallar por no poder parsear el JSON. |
| `PATCH`/`POST` después | 200 desde el respaldo. Cada intento puede tardar ~1 s extra. | — |
| Escritura que llega a una instancia sin lease (raro) | **503** `{"code":"NOT_LEASE_HOLDER"}` | Reintentar tras 1–2 s. |

**Reintentos seguros.** El gateway no reenvía un POST/PATCH ya enviado. Ante 502, 504 o un timeout,
la app no sabe si la operación se aplicó. Antes de repetirla, debe hacer `GET /deliveries/{id}` y
**solo repetir si el estado no avanzó**. Si es 503 `NOT_LEASE_HOLDER`, puede repetir directamente.
Para aceptar una oferta, debe seguir usando `Idempotency-Key`. Las transiciones son condicionales: si
la operación ya se aplicó, repetirla da `409 INVALID_DELIVERY_TRANSITION` y no crea un duplicado.
