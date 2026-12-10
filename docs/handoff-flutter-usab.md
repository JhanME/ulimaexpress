# Handoff para Flutter: vigencia de ofertas (ESC-REP-USAB-01)

**Sin cambios de contrato.** Lo que la demo necesita ya existe en el backend (OpenAPI delivery 1.3.0).

## Lo que garantiza el servidor

- `GET /api/v1/delivery-offers` (sin parámetro = bandeja vigente) devuelve en cada oferta
  `expiresAt` en ISO 8601 UTC con milisegundos, p. ej. `"2026-12-10T17:56:18.544Z"`. Una oferta
  sale de la bandeja en cuanto vence (se filtra por hora, no espera al barrido).
- `POST /api/v1/delivery-offers/{offerId}/accept` vuelve a comprobar la vigencia **en el servidor**,
  con la oferta bloqueada. Si venció responde:

  ```http
  HTTP/1.1 409 Conflict
  {"code":"OFFER_EXPIRED","message":"La oportunidad de entrega expiro.","traceId":"…"}
  ```

  Respuesta real obtenida por `http://18.220.121.36:3001` el 2026-12-10.
- Sin cambios: si otro repartidor ganó, `409 OFFER_ALREADY_ASSIGNED`; si ya no está disponible por
  otra razón, `409 OFFER_NOT_AVAILABLE`. Repetir la aceptación con la **misma** `Idempotency-Key`
  devuelve el mismo resultado (200), aunque la oferta haya vencido después.

## Qué hacer en la app

- La cuenta regresiva de la tarjeta se calcula con `expiresAt` (convertida a hora local). Es solo
  ayuda visual: la decisión la toma el servidor.
- Ante `409 OFFER_EXPIRED`: mensaje claro («Esta oferta venció»), quitar la tarjeta de la bandeja y
  refrescar el listado. No reintentar.
- Distinguir por `code`, no por el texto de `message`.

## Demo en el celular

- Gateway: `API_BASE_URL=http://18.220.121.36:3001`.
- Repartidor: `alex@aloe.ulima.edu.pe` / `Demo1234!`.
- **Oferta A** (TTL normal, 30 min): aceptarla -> 200 y la entrega queda `ASIGNADO`.
- **Oferta B**: backend la deja con pocos segundos de vida justo antes de abrir su tarjeta. Esperar a
  que la cuenta llegue a 0 y pulsar «Aceptar» -> `409 OFFER_EXPIRED`.
- Orden sugerido: primero B (vence) y después A (se acepta). Si se acepta A primero, el repartidor
  queda ocupado, pero B sigue respondiendo `OFFER_EXPIRED`, porque la vigencia se comprueba antes
  que la disponibilidad del repartidor.

## Pasos de backend (en la EC2, justo antes de exponer)

```bash
ssh -i <demo_ulima.pem> ubuntu@18.220.121.36
cd ~/ulimaexpress && export USAB_STATE=$HOME/usab-ofertas-state.json
node scripts/demo/usab-ofertas.mjs preparar     # libera a alex y crea A y B (30 min cada una)
node scripts/demo/usab-ofertas.mjs estado       # bandeja y segundos restantes
node scripts/demo/usab-ofertas.mjs vencer 20    # justo antes de abrir la tarjeta de B
node scripts/demo/usab-ofertas.mjs comprobar    # opcional, tras vencer B: confirma 409 OFFER_EXPIRED
```

- `preparar` libera a los repartidores de demo: completa su entrega activa con el OTP del pedido.
  Hacerlo **después** de la demo de trazabilidad, que usa la entrega en RECOGIDO de alex.
- Ofertas creadas con más de 30 min de antelación vencen solas. Para recrear ambas, volver a
  ejecutar `preparar`: rechaza las antiguas de la bandeja y crea dos nuevas.
- `vencer` solo modifica la oferta B creada por el script y solo si sigue `PENDING`.

Ensayo local (2026-12-10): B vencida -> `409 OFFER_EXPIRED`; A aceptada -> 200 `ASIGNADO`; misma
`Idempotency-Key` -> 200 con la misma entrega; otro repartidor sobre A -> `409
OFFER_ALREADY_ASSIGNED`; el barrido marcó B como `EXPIRED`.
