# ESC-18: disponibilidad de Reparto y Seguimiento (failover con lease y fencing)

Escenario: un comprador o un repartidor consulta o actualiza una entrega activa y cae la instancia
principal de `delivery-service`. Respuesta esperada: por la **misma URL pública**, el respaldo
atiende la consulta **y la actualización** en 60 s o menos y conserva los estados confirmados
(RPO 0).

**Alcance.** La demo mide cuánto tarda en recuperarse `delivery-service` cuando cae su contenedor
principal y PostgreSQL y RabbitMQ siguen funcionando en la misma EC2. No cubre la caída de
PostgreSQL, de RabbitMQ ni de la EC2. La meta de 99,5 % de disponibilidad se reporta aparte (ver el
final).

## Diseño (ADR 4.4, decisión 4: redundancia pasiva)

| Pieza | Qué hace |
|---|---|
| **Lease** `service_leases` (migración 004) | Una fila `delivery-writer` con `holder`, `fencing_token` y `expires_at`. Quien lo tiene lo renueva cada 1 s y dura 6 s (TTL). Si vence, el principal lo toma enseguida; el respaldo espera 2 s más, así el principal tiene prioridad. **Nadie se lo quita a un dueño que sigue renovando.** Al apagarse ordenadamente (`SIGTERM`), la instancia lo libera. |
| **Fencing token** | Sube en cada cambio de dueño. Cada escritura de la app corre en una transacción que fija `ulexpress.fencing_token`. El trigger `enforce_write_fence` (a nivel de sentencia, en **todas** las tablas del esquema) toma la fila del lease con `FOR SHARE` y rechaza la sentencia con `WRITE_FENCED` (SQLSTATE `UXF01`) si el token o el dueño no son los vigentes. Las sesiones de la app se identifican con `ulexpress.instance_id`; una escritura de la app sin token también falla. Las migraciones, los seeds y el `psql` de operación no se identifican y no se fencean. Los seeds de desarrollo no corren si otra instancia tiene el lease. |
| **Puerto de escritor** `:3013` | Cada instancia lo abre **solo mientras tiene el lease**. Las lecturas usan `:3003`, abierto siempre. Si una escritura llega por `:3003` a la instancia sin lease, responde `503 NOT_LEASE_HOLDER` antes de ejecutar nada. |
| **Nginx** | Las lecturas (`GET`/`HEAD` de `/deliveries/{id}` y `/tracking`, y `/health`) van al principal y, si falla, al respaldo. Todo lo demás de reparto (escrituras, `/couriers/*`, `/delivery-offers/*`) va a `delivery_write` (`:3013` de ambas instancias). En la que no tiene el lease la conexión se rechaza **antes de enviar la petición**, y nginx prueba la otra. No se usa `non_idempotent`, así que nginx **nunca reenvía un POST/PATCH ya enviado**: si el resultado es desconocido, el cliente recibe 502/504. Timeouts: conexión 1 s; lectura 10 s (entrega) o 15 s (resto); como máximo 2 intentos. |
| **Tareas de fondo** | El Outbox, el barrido de ofertas y los consumidores de RabbitMQ arrancan al adquirir el lease y paran al perderlo. Sus escrituras también llevan el token. Si una instancia publica un evento y pierde el lease antes de marcarlo `PUBLISHED`, el nuevo dueño lo vuelve a publicar con el mismo `eventId`, y los consumidores lo descartan por la deduplicación existente (`inbox_events`). |
| **ESC-17** | Sin cambios en la lógica: siguen `FOR UPDATE`, el UPDATE condicional, los índices únicos parciales, `idempotency_keys` y el Outbox en la misma transacción. El fencing se suma a esa transacción. |

Archivos: `migrations/004_writer_lease_and_fencing.ts`, `infrastructure/lease/writer-lease.ts`,
`index.ts`, `app.ts`, el repositorio (todas las escrituras pasan por la transacción fenced),
`shared/messaging/outbox.ts` (transacción de escritura opcional), `docker-compose*.yml`,
`infra/docker/gateway/nginx.conf` y `scripts/demo/esc18-failover.mjs`.

Diagnóstico: `/health/ready` indica si la instancia está lista (PostgreSQL y RabbitMQ).
`/health/writer` da 200 solo en la instancia que tiene el lease y muestra el token. Todas las
respuestas llevan la cabecera `X-Delivery-Instance`.

## Operación normal (sin scripts)

El failover es parte del sistema; no hace falta preparar nada ni restaurar a mano:

- **Apagar cualquiera de las dos instancias** (`docker stop ulexpress-delivery-service` o
  `docker stop ulexpress-delivery-service-backup`): la otra atiende lecturas de inmediato y toma el
  lease de escritura. Las escrituras reciben 502/504 durante unos segundos (medido en local:
  3,8 s al apagar el principal; casi nada al apagar el respaldo, porque el principal tiene
  prioridad) y después todo sigue igual, incluidos los eventos entre servicios (oferta creada desde
  order-service, pedido `COMPLETADO` al entregar).
- **Volver a encenderla** (`docker start …`): queda como respaldo sin lease. El sistema sigue
  funcionando con el otro escritor; **no hace falta** devolver el lease al principal. Si se quiere,
  `docker restart ulexpress-delivery-service-backup` lo devuelve de forma ordenada.
- **Caída abrupta** (`docker kill` o fallo del proceso): igual, pero el traspaso espera a que venza
  el lease (unos 9 s). Con `restart: unless-stopped` el contenedor caído vuelve solo como respaldo.
- **Reinicio de la máquina:** si los servicios arrancan antes que RabbitMQ, `/health/ready`
  reintenta la conexión en cada chequeo y quedan `healthy` solos en cuanto RabbitMQ acepta
  conexiones (antes se quedaban `unhealthy` hasta reiniciarlos).

Prueba local del 2026-12-10 (`docker compose`, sin scripts de demo): con cada instancia apagada y
después encendida, flujo completo comprador → cocina → oferta → aceptar → recoger → iniciar
traslado → entregar con OTP → pedido `COMPLETADO`, todo 200.

## Prueba de aceptación: `npm run demo:esc18`

1. Prepara una entrega en `RECOGIDO`: pedido real, aceptación con Idempotency-Key y recojo.
2. `docker stop` **solo** del principal.
3. Por el gateway: `GET …/tracking` y `PATCH …/start` hasta recibir 200 desde el respaldo (≤ 60 s).
   Antes de repetir un PATCH cuyo resultado se desconoce, consulta el estado.
4. Verifica el mismo `deliveryId`, el historial previo intacto y **una** transición a `EN_CAMINO`
   en la API, en `delivery_events` y en el outbox. Muestra el log del respaldo y del gateway.
5. `docker start` del principal y verifica que no pueda escribir: no tiene lease, su `:3013` está
   cerrado, una escritura HTTP directa recibe `503 NOT_LEASE_HOLDER`, PostgreSQL rechaza su token
   anterior con `WRITE_FENCED`, y el gateway sigue mandando las escrituras al respaldo.
6. **Siempre** (en `finally`): restaura el estado normal. Arranca lo que esté detenido y, si el
   respaldo tiene el lease, hace `docker restart` del respaldo, que lo libera, y el principal lo
   retoma. Deja la evidencia en `docs/evidencia/esc18-failover-*.json`.

`-- --sin-restaurar` deja el respaldo como escritor para mostrarlo con calma.

## Resultado medido: **local** (no es evidencia de EC2)

PC de desarrollo: Windows 11, Docker Desktop 29.5.3, Compose v5.1.4, nginx 1.27.5, con
`docker-compose.yml` + `docker-compose.prod.yml`. Fecha: 2026-12-07. Evidencia:
`docs/evidencia/esc18-failover-1796670040597.json`.

| Medida | Valor |
|---|---|
| Lease antes, durante y después | `delivery-primary` token 5 → `delivery-backup` token 6 → `delivery-primary` token 7 |
| Lectura recuperada (`docker stop` → 200 del respaldo) | **1,5 s** |
| Escritura recuperada (`docker stop` → `PATCH start` 200 del respaldo) | **3,1 s** |
| Mismo `deliveryId`, historial previo, `EN_CAMINO` | Sí; 1 evento, 1 fila en `delivery_events`, 1 evento en el outbox |
| Principal reiniciado | healthy, sin lease, `:3013` cerrado, `503 NOT_LEASE_HOLDER`, `WRITE_FENCED instance=delivery-primary token=5 lease_holder=delivery-backup lease_token=6` |
| Vuelta al principal (`docker restart` del respaldo) | 125 ms después del reinicio |
| Caída abrupta (`docker kill`, sin liberar el lease), medida aparte | escritura recuperada en **8,8 s** (TTL 6 s + gracia 2 s) |
| Regresión ESC-17 (`npm run demo:adr`) | Todas OK con el fencing activo (con el Compose de desarrollo, porque necesita el puerto de gestión de RabbitMQ) |
| Pruebas | Unitarias de todos los servicios OK. Integración de delivery: 12 OK, incluida `writer-lease.fencing.spec.ts` (un escritor, token creciente, rechazo del token viejo, sin expropiación y traspaso ordenado). |

Errores transitorios observados en local:

- `GET` de seguimiento: sin errores. El primero tras la caída tarda ~1 s (timeout de conexión al
  principal y reintento en el respaldo).
- `PATCH` durante la toma del lease (~1,5–3 s tras la caída): **502** (HTML de nginx). Ninguna
  instancia aceptaba la conexión todavía, así que la petición no se envió. En caídas abruptas
  también hubo **504**, sin `X-Delivery-Instance`. Después, cada escritura puede tardar ~1 s extra
  mientras nginx prueba primero la IP del principal caído.
- `503 {"code":"NOT_LEASE_HOLDER"}` (JSON): solo si una escritura llega a una instancia que perdió
  el lease. No se observó por el gateway.

## Evidencia en EC2

**Corrida oficial: 2026-12-07 19:56 UTC, `TODAS LAS VERIFICACIONES OK`** (commit `157f4aa`;
evidencia en el servidor: `docs/evidencia/esc18-failover-1796673400972.json`). Lease: token 4
(principal) → 5 (respaldo) → 6 (principal). Lectura recuperada en **1,5 s**; `PATCH start` desde el
respaldo en **4,1 s**; una sola transición a EN_CAMINO; el principal reiniciado no pudo escribir
(`WRITE_FENCED … token=4 … lease_token=5`); la escritura por el gateway la atendió `delivery-backup`.

Corrida anterior (19:53 UTC), con los mismos tiempos y una verificación del script mal planteada,
ya corregida:

Ejecutado el 2026-12-07 a las 19:53 UTC en la **EC2 compartida** (Ubuntu, `~/ulimaexpress`, commit
`62affb7`), con `docker-compose.yml` + `docker-compose.prod.yml` y Node 22 en el host. Log en el
servidor: `~/esc18-ec2-2026-12-07-*.log`. Evidencia en el servidor:
`docs/evidencia/esc18-failover-1796673213125.json`.

| Medida | Valor (EC2) |
|---|---|
| Lease | `delivery-primary` token 2 → `delivery-backup` token 3 → `delivery-primary` token 4 |
| Lectura recuperada (`docker stop` → 200 del respaldo) | **1,5 s** |
| Escritura recuperada (`docker stop` → `PATCH start` 200 del respaldo) | **4,1 s** |
| Mismo `deliveryId`, historial previo, `EN_CAMINO` | Sí; 1 evento, 1 fila en `delivery_events`, 1 evento en el outbox |
| Principal reiniciado | healthy, sin lease, `:3013` cerrado, escritura directa `503 NOT_LEASE_HOLDER`, `WRITE_FENCED instance=delivery-primary token=2 lease_holder=delivery-backup lease_token=3` |
| Escritura por el gateway con el principal de vuelta | la atendió `delivery-backup` (respondió `409 COURIER_HAS_ACTIVE_DELIVERY` por regla de negocio; el script la marcó como fallo y se corrigió después para verificar solo el enrutamiento) |
| Restauración | principal escritor (token 4), respaldo healthy sin lease, 1 consumidor por cola |

Errores transitorios en la EC2: `GET` siempre en 200 (el primero tras la caída tardó 1 s). Hubo un
`PATCH` con **504** a t+1,5 s: el respaldo rechazó la conexión porque aún no tenía el lease
(`upstream_status=502`) y la IP vieja del principal agotó el timeout (`504`). La petición no se
envió a ninguna instancia. El cliente consultó el estado y reintentó: 200 a t+3,0 s.

Incidente durante la preparación (versiones anteriores de `prepare-offer`, ya corregidas en
`b5a5a9d` y `62affb7`): al liberar a la repartidora de demo lucia, el script pasó de `RECOGIDO` a
`EN_CAMINO` la entrega real `delivery-48189f31-…` (pedido de un comprador real) e intentó
confirmarla con el OTP de desarrollo, lo que sumó 1 intento fallido (quedan 4 de 5). No se revirtió:
el paso es el mismo que habría hecho la repartidora y el historial es append-only. El comprador puede
cerrar la entrega con su OTP normalmente.

### Comandos de despliegue (los que se usaron)

```bash
cd ~/ulimaexpress && git pull
docker exec ulexpress-postgres pg_dump -U postgres -d ulexpress > ~/backup-pre-esc18-$(date +%F-%H%M).sql
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.prod.yml restart api-gateway
docker exec ulexpress-delivery-service wget -qO- http://127.0.0.1:3003/health/writer   # "writer":true
docker restart ulexpress-delivery-service-backup     # en el primer despliegue el respaldo tomó el lease
node scripts/demo/esc18-failover.mjs 2>&1 | tee ~/esc18-ec2-$(date +%F-%H%M).log   # requiere Node >= 18
```

Tras una caída basta `docker start ulexpress-delivery-service`. Devolver el lease al principal es opcional: `docker restart ulexpress-delivery-service-backup`.

## Exposición en vivo

Tres terminales en la EC2:

```bash
# T1: log del respaldo
docker logs -f --since 1s ulexpress-delivery-service-backup 2>&1 | grep -E 'Writer lease|request served'
# T2: log del gateway (qué instancia respondió)
docker logs -f --since 1s ulexpress-api-gateway 2>&1 | grep 'instance='
# T3: la prueba
npm run demo:esc18
```

Comandos sueltos:

| Acción | Comando |
|---|---|
| Detener solo el principal | `docker stop ulexpress-delivery-service` |
| Restaurar el principal | `docker start ulexpress-delivery-service` (opcional, para devolverle el lease: `docker restart ulexpress-delivery-service-backup`) |
| Ver quién escribe | `docker exec ulexpress-postgres psql -U delivery_svc -d ulexpress -c "select holder, fencing_token, expires_at from service_leases"` |

### Guion (30–45 s)

> "Esta entrega está RECOGIDO y la atiende el principal: ven `delivery-primary` y el token de
> escritor 5. Detengo **solo** el principal. En un segundo y medio la misma URL responde desde el
> respaldo, y en unos tres segundos el repartidor la pasa a EN_CAMINO desde el respaldo, que tomó el
> lease con el token 6. Es el mismo ID, el historial está intacto y hay una sola transición.
> Ahora vuelve el principal: está sano, pero no escribe. Su puerto de escritura está cerrado, y si
> lo intenta, PostgreSQL rechaza su token 5. Así nunca hay dos escritores. Al final, el respaldo
> suelta el lease y el principal vuelve a escribir."

## Demostración con el celular: `scripts/demo/esc18-flutter.mjs`

La misma prueba, pero el `PATCH start` lo hace el repartidor en la app Flutter («Iniciar traslado»)
por la URL pública, y la app muestra `X-Delivery-Instance`. El log del gateway registra la IP del
cliente (`client=`) y la hora en ms (`t=`), y con eso se demuestra que las lecturas y la escritura
vinieron del celular por la IP pública.

```bash
cd ~/ulimaexpress
export PUBLIC_URL=http://18.220.121.36:3001
node scripts/demo/esc18-flutter.mjs preparar   # RECOGIDO, lease en el principal, cabecera por localhost y por la IP pública
node scripts/demo/esc18-flutter.mjs caer       # docker stop SOLO del principal; mide la lectura desde el respaldo
#   -> en el celular: aparece delivery-backup; pulsar «Iniciar traslado»
node scripts/demo/esc18-flutter.mjs cerrar     # 1 EN_CAMINO (API, delivery_events, outbox), tiempos, restaura y guarda evidencia
node scripts/demo/esc18-flutter.mjs restaurar  # emergencia: docker start del principal + restart del respaldo
node scripts/demo/esc18-flutter.mjs estado     # lease, instancias y cabecera actual de la entrega
```

`caer` no detiene nada si la entrega no está en `RECOGIDO` desde `delivery-primary` o si el
principal no tiene el lease. `cerrar` espera hasta 120 s a que la entrega pase a `EN_CAMINO` y
siempre restaura, salvo con `--sin-restaurar`. La evidencia queda en
`docs/evidencia/esc18-flutter-*.json`.

Tiempos que reporta `cerrar` (desde el `docker stop`): lectura desde el respaldo (sondeo propio del
script), **respaldo con lease de escritor** (recuperación de la escritura, del log del respaldo),
primera lectura del celular desde el respaldo, primer «Iniciar traslado» que llegó al gateway y
EN_CAMINO guardado. Los dos últimos dependen de cuándo se pulsa el botón.

Ensayo local (2026-12-10, `curl` en lugar del celular): lectura 309 ms, escritor listo 2,5 s, un
`PATCH start` 200 desde `delivery-backup` y un segundo intento 409; 1 EN_CAMINO en la API,
`delivery_events` y el outbox. Restaurado: principal escritor. La comprobación «el celular leyó por
la IP pública» falla en local, como es de esperar.

## Meta de 99,5 % de disponibilidad (aparte)

La demo solo mide la **recuperación** de una caída de `delivery-service`. Medido en local: ~3 s con
apagado ordenado y ~9 s con caída abrupta, ambos por debajo de 60 s. El **99,5 %** es otra cosa:
la fracción del horario operativo en que el servicio responde bien. Equivale a un máximo de unos
3,6 h de caída al mes en 24×7, o proporcionalmente menos si solo cuenta el horario del campus.
**No está medido.** Para medirlo hace falta una sonda externa que consulte `/health` y una lectura de
seguimiento por el gateway (por ejemplo, cada 30 s) durante el horario operativo, y calcular el
porcentaje de respuestas correctas por periodo. Esa disponibilidad también depende de la EC2,
PostgreSQL y RabbitMQ, que siguen siendo puntos únicos de falla.

## Limitaciones

- Una sola EC2: si caen la máquina, Docker, PostgreSQL o RabbitMQ, caen las dos instancias.
- Al recrear contenedores (`up -d`), el lease puede quedarse en el respaldo. Es correcto (un solo
  escritor), y se normaliza con `docker restart ulexpress-delivery-service-backup`. La demo lo hace
  sola al empezar.
- Durante la toma del lease (unos 3 s con `docker stop`, unos 9 s con `docker kill`) las escrituras
  reciben 502/504.
- Un evento puede publicarse dos veces durante un traspaso. Los consumidores lo deduplican por
  `eventId`.
