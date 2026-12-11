# UL Express — Backend · Reparto y Seguimiento

Backend de **UL Express**, una plataforma de pedidos y reparto dentro del campus de la Universidad de Lima: los estudiantes piden comida a las cafeterías y otros estudiantes, habilitados como repartidores, la entregan en un punto del campus.

Este repositorio contiene el sistema completo (4 microservicios + gateway + infraestructura), pero el foco de este documento es el servicio del que fuimos responsables: **`delivery-service` (Reparto y Seguimiento)**. Es el que concentra los problemas arquitectónicos más interesantes: concurrencia entre repartidores que compiten por la misma oferta, alta disponibilidad con un único escritor y consistencia entre servicios mediante eventos.

> Proyecto del curso de Arquitectura de Software (2026-2, Grupo 2). Calificación final: **19/20**.

---

## Índice

1. [Vista general del sistema](#1-vista-general-del-sistema)
2. [Cómo se comunican los servicios](#2-cómo-se-comunican-los-servicios)
3. [El servicio de Reparto en detalle](#3-el-servicio-de-reparto-en-detalle)
4. [Decisiones de arquitectura](#4-decisiones-de-arquitectura)
5. [Atributos de calidad y evidencia](#5-atributos-de-calidad-y-evidencia)
6. [Stack y estructura del repositorio](#6-stack-y-estructura-del-repositorio)
7. [Cómo ejecutarlo](#7-cómo-ejecutarlo)
8. [Limitaciones conocidas](#8-limitaciones-conocidas)

---

## 1. Vista general del sistema

Arquitectura de **microservicios** con un **API Gateway** (nginx) como única entrada pública, **base de datos por servicio** (un esquema y un rol de PostgreSQL por servicio, sin acceso cruzado) y **mensajería asíncrona** sobre RabbitMQ.

```mermaid
flowchart LR
    subgraph Clientes
        APP["App móvil Flutter<br/>(comprador / repartidor)"]
        COC["Panel web /cocina/<br/>(encargado de cafetería)"]
        ADM["Panel web /admin/<br/>(administrador)"]
    end

    GW["API Gateway<br/>nginx · :3001"]

    subgraph Servicios
        US["user-service<br/>:3002<br/>Identidad y roles"]
        CS["catalog-service<br/>:3004<br/>Cafeterías y productos"]
        OS["order-service<br/>:3005<br/>Carrito, pedidos y pago"]
        DS["delivery-service<br/>:3003 lectura · :3013 escritura<br/><b>Reparto y Seguimiento</b>"]
        DSB["delivery-service-backup<br/>(respaldo pasivo)"]
    end

    MQ[("RabbitMQ<br/>exchange topic<br/>ulexpress.events")]

    subgraph PG["PostgreSQL 16 · un esquema por servicio"]
        DBU[(esquema_usuarios)]
        DBC[(esquema_catalogo)]
        DBO[(esquema_pedidos)]
        DBD[(esquema_reparto)]
    end

    SMTP["SMTP<br/>(códigos por correo)"]

    APP & COC & ADM --> GW
    GW --> US & CS & OS
    GW --> DS
    GW -. failover .-> DSB

    US --> DBU
    CS --> DBC
    OS --> DBO
    DS --> DBD
    DSB --> DBD

    US & CS & OS & DS <--> MQ
    US --> SMTP

    style DS fill:#1f6feb,color:#fff,stroke:#0b3d91
    style DSB fill:#6e9ef5,color:#fff,stroke:#0b3d91
    style DBD fill:#cfe0ff,stroke:#0b3d91
```

| Servicio | Responsabilidad (bounded context) | Esquema |
|---|---|---|
| `user-service` | Registro con correo institucional, verificación y recuperación por código, login JWT, sesiones revocables, roles y solicitudes para ser repartidor | `esquema_usuarios` |
| `catalog-service` | Cafeterías, categorías, productos, precios con historial y disponibilidad | `esquema_catalogo` |
| `order-service` | Carrito, checkout, pago (pasarela simulada), estados de cocina, código de entrega (OTP) | `esquema_pedidos` |
| **`delivery-service`** | **Repartidores, ofertas por rondas, aceptación exclusiva, recogida, trayecto, ubicación, confirmación con OTP, abandono e incidencias** | **`esquema_reparto`** |
| `api-gateway` | Enrutado `/api/v1`, failover de Reparto, paneles web estáticos | — |

---

## 2. Cómo se comunican los servicios

El sistema combina **dos estilos de integración**, elegidos según la necesidad de cada interacción:

| Estilo | Cuándo se usa | Ejemplo |
|---|---|---|
| **REST síncrono** (interno, con JWT de servicio) | Cuando se necesita una respuesta inmediata para decidir | Reparto valida el OTP de entrega contra Pedidos; Pedidos valida precios contra Catálogo |
| **Eventos asíncronos** (RabbitMQ, topic exchange) | Cuando un servicio informa un hecho y no necesita esperar | `order.ready_for_delivery` crea la entrega; `delivery.delivered` completa el pedido |

### Mapa de dependencias

```mermaid
flowchart LR
    US[user-service]
    CS[catalog-service]
    OS[order-service]
    DS[delivery-service]

    CS -- "REST: directorio de usuarios" --> US
    OS -- "REST: validar productos y precios" --> CS
    DS -- "REST: POST /internal/v1/orders/:id/delivery-code/verify" --> OS

    US == "user.courier_role_updated" ==> DS
    OS == "order.ready_for_delivery" ==> DS
    DS == "delivery.delivered<br/>delivery.sin_repartidor" ==> OS

    style DS fill:#1f6feb,color:#fff
```

Flechas finas: llamadas REST. Flechas gruesas: eventos publicados y consumidos.

### Contratos de eventos

Todos los eventos viajan en un sobre común (`eventId`, `eventType`, `eventVersion`, `occurredAt`, `correlationId`, `producer`, `data`) y tienen su **JSON Schema versionado** en [`contratos/eventos/`](contratos/eventos). Las APIs REST están definidas en OpenAPI en [`contratos/apis/`](contratos/apis).

| Evento | Productor | Consumidor | Efecto |
|---|---|---|---|
| `user.courier_role_updated` | user | **delivery** | Habilita o deshabilita al repartidor |
| `order.ready_for_delivery` | order | **delivery** | Crea la entrega y abre la primera ronda de ofertas |
| `delivery.assigned` | **delivery** | — | Notifica la asignación |
| `delivery.delivered` | **delivery** | order | El pedido pasa a `COMPLETADO` |
| `delivery.sin_repartidor` | **delivery** | order | Se registra que no hubo repartidor; Pedidos decide qué hacer |
| `delivery.incident_reported`, `delivery.abandoned` | **delivery** | — | Trazabilidad de excepciones |

### Garantías de entrega: Outbox + Inbox

Publicar en RabbitMQ y escribir en la base de datos no puede hacerse de forma atómica. Para no perder eventos ni procesarlos dos veces se usan dos patrones, implementados una sola vez en [`backend/shared`](backend/shared/src/messaging):

```mermaid
sequenceDiagram
    autonumber
    participant API as Caso de uso (delivery)
    participant DB as PostgreSQL (esquema_reparto)
    participant OB as OutboxDispatcher
    participant MQ as RabbitMQ
    participant C as Consumidor (order)
    participant DBO as PostgreSQL (esquema_pedidos)

    API->>DB: BEGIN
    API->>DB: UPDATE deliveries SET status='ENTREGADO'
    API->>DB: INSERT delivery_events, audit_logs
    API->>DB: INSERT outbox_events (delivery.delivered)
    API->>DB: COMMIT
    loop cada pocos segundos
        OB->>DB: SELECT eventos PENDING
        OB->>MQ: publish (eventId)
        OB->>DB: marcar PUBLISHED
    end
    MQ->>C: delivery.delivered
    C->>DBO: BEGIN · INSERT inbox_events(eventId)
    alt eventId nuevo
        C->>DBO: pedido → COMPLETADO · COMMIT
    else eventId repetido
        C->>DBO: ROLLBACK (se descarta)
    end
    C-->>MQ: ack
```

- **Transactional Outbox:** el evento se guarda en la misma transacción que el cambio de estado; si la transacción falla, no hay evento. Entrega *at-least-once*.
- **Inbox idempotente:** el consumidor registra cada `eventId`; un duplicado se descarta. El resultado neto es *exactly-once* en el efecto.
- **Resiliencia:** los consumidores reintentan al arrancar y se reconectan solos si RabbitMQ cae (`startConsumerWithRetry`).

---

## 3. El servicio de Reparto en detalle

### 3.1 Arquitectura interna: hexagonal (puertos y adaptadores)

Cada servicio sigue la misma estructura en capas. El dominio no conoce Express, Knex ni RabbitMQ; depende de **puertos** (interfaces) que la infraestructura implementa.

```mermaid
flowchart TB
    subgraph API["api/ — adaptadores de entrada"]
        R["delivery.routes.ts<br/>Express + validación Zod"]
    end
    subgraph APP["application/ — casos de uso"]
        S1[OfferService]
        S2[DeliveryService]
        S3[CourierService]
    end
    subgraph DOM["domain/ — núcleo sin dependencias"]
        E["Entidades y estados<br/>delivery.entity.ts"]
        P["search-policy.ts<br/>rondas, radio, elegibilidad"]
        PORTS["ports/<br/>repositorios · validador OTP"]
    end
    subgraph INF["infrastructure/ — adaptadores de salida"]
        REPO["KnexDeliveryRepository<br/>(transacciones, locks, fencing)"]
        OTP["RestOrderOtpValidator"]
        LEASE["WriterLease"]
        MSG["Outbox / consumidores<br/>(shared)"]
    end

    R --> S1 & S2 & S3
    S1 & S2 & S3 --> E & P & PORTS
    REPO -. implementa .-> PORTS
    OTP -. implementa .-> PORTS
```

```
delivery-service/src
├── api/             routes + DTOs (contrato HTTP)
├── application/     OfferService, DeliveryService, CourierService
├── domain/          entidades, política de búsqueda, puertos
├── infrastructure/  repositorio Knex, migraciones, lease, adaptadores OTP
├── config/          variables de entorno validadas
└── index.ts         composición: lease, consumidores, outbox, barrido
```

### 3.2 Ciclo de vida de una entrega

```mermaid
stateDiagram-v2
    [*] --> BUSCANDO_REPARTIDOR: order.ready_for_delivery
    BUSCANDO_REPARTIDOR --> BUSCANDO_REPARTIDOR: vence la ronda N<br/>(abre ronda N+1, radio mayor)
    BUSCANDO_REPARTIDOR --> ASIGNADO: oferta aceptada<br/>(exclusiva)
    BUSCANDO_REPARTIDOR --> SIN_REPARTIDOR: se agotan las rondas
    ASIGNADO --> RECOGIDO: pickup
    RECOGIDO --> EN_CAMINO: start
    EN_CAMINO --> ENTREGADO: OTP válido
    ASIGNADO --> BUSCANDO_REPARTIDOR: abandono
    RECOGIDO --> EN_INCIDENCIA: incidencia
    EN_CAMINO --> EN_INCIDENCIA: incidencia
    ENTREGADO --> [*]
    SIN_REPARTIDOR --> [*]
```

Cada transición queda registrada en `delivery_events` (historial que ve el comprador, con `actorLabel`), en `audit_logs` (append-only, protegido por trigger) y, si corresponde, en el outbox.

### 3.3 Flujo de punta a punta

```mermaid
sequenceDiagram
    autonumber
    actor B as Comprador
    actor K as Cafetería
    actor R as Repartidor
    participant GW as Gateway
    participant OS as order-service
    participant MQ as RabbitMQ
    participant DS as delivery-service

    B->>GW: POST /orders/checkout + pago
    GW->>OS: pedido PAGADO · genera OTP (hash + cifrado)
    K->>GW: PATCH /orders/:id/kitchen-status = LISTO_PARA_REPARTO
    GW->>OS: actualizar estado
    OS-->>MQ: order.ready_for_delivery (outbox)
    MQ-->>DS: consumir (inbox)
    DS->>DS: crear entrega BUSCANDO_REPARTIDOR + oferta ronda 1 (500 m)
    R->>GW: GET /delivery-offers
    GW->>DS: ofertas para repartidores elegibles
    R->>GW: POST /delivery-offers/:id/accept (Idempotency-Key)
    GW->>DS: aceptación exclusiva → ASIGNADO
    R->>GW: PATCH /deliveries/:id/pickup · /start
    B->>GW: GET /deliveries/:id/tracking
    R->>GW: POST /deliveries/:id/confirmation {otp}
    GW->>DS: confirmar
    DS->>OS: REST interno: verificar código de entrega
    OS-->>DS: VALID
    DS->>DS: ENTREGADO
    DS-->>MQ: delivery.delivered (outbox)
    MQ-->>OS: pedido COMPLETADO
```

### 3.4 Búsqueda de repartidor por rondas

Una oferta no se muestra a todos: se muestra a los repartidores **elegibles** dentro de un radio que crece por rondas ([`search-policy.ts`](backend/servicios/delivery-service/src/domain/search-policy.ts)).

| Ronda | Radio | Plazo |
|---|---|---|
| 1 | 500 m | 30 min |
| 2 | 1000 m | 30 min |
| 3 | 1500 m (tope) | 30 min |
| — | se agotan las rondas → `SIN_REPARTIDOR` + evento | — |

Un repartidor es elegible si está habilitado, `DISPONIBLE`, dio consentimiento de ubicación, no tiene otra entrega activa y su última ubicación es reciente y está dentro del radio (distancia haversine). Si no lo es, la API responde `409 COURIER_NOT_ELIGIBLE` con el motivo concreto. La política es una **función pura del dominio**, configurable por entorno y probada con unitarias; cada ronda guarda el radio con el que se abrió, así un cambio de configuración no altera las rondas en curso.

La apertura de la ronda siguiente la hace el barrido periódico en la **misma transacción** que expira la anterior, con UPDATE condicional y un índice único `(delivery_id, round_number)`, para que dos barridos concurrentes nunca abran la misma ronda dos veces.

---

## 4. Decisiones de arquitectura

### ADR-1 · Aceptación exclusiva de una oferta (ESC-17)

**Problema.** Varios repartidores ven la misma oferta. Si dos la aceptan a la vez, el pedido no puede asignarse dos veces, ni quedar dos repartidores `OCUPADO`, ni publicarse dos `delivery.assigned`. Además, los reintentos de red del móvil no deben duplicar efectos.

**Decisión.** Resolver la exclusividad **dentro de PostgreSQL**, sin Redis ni locks distribuidos (Redis no estaba aprobado en la arquitectura de referencia):

```mermaid
sequenceDiagram
    participant R1 as Repartidor 1
    participant R2 as Repartidor 2
    participant DB as PostgreSQL

    par casi al mismo tiempo
        R1->>DB: BEGIN · SELECT oferta FOR UPDATE
        R2->>DB: BEGIN · SELECT oferta FOR UPDATE (espera)
    end
    R1->>DB: validar · UPDATE deliveries ... WHERE status='BUSCANDO_REPARTIDOR' AND courier_id IS NULL
    R1->>DB: oferta ACCEPTED · otras INVALIDATED · repartidor OCUPADO<br/>delivery_events + audit + outbox + idempotency_keys
    R1->>DB: COMMIT
    DB-->>R1: 200 ASIGNADO
    DB-->>R2: se libera el lock · la oferta ya no está PENDING
    R2->>DB: ROLLBACK · auditar intento fuera de la transacción
    DB-->>R2: 409 OFFER_ALREADY_ASSIGNED
```

| Mecanismo | Qué garantiza |
|---|---|
| `SELECT … FOR UPDATE` sobre la oferta y el repartidor | Serializa a quienes compiten |
| UPDATE condicional sobre la entrega | Solo una transacción puede asignarla |
| Índices únicos parciales (`uq_deliveries_active_order`, `uq_deliveries_active_courier`) | Defensa en profundidad: una entrega activa por pedido y por repartidor |
| Todo en una transacción (entrega, oferta, repartidor, historial, auditoría, outbox) | Atomicidad |
| `Idempotency-Key` consultada **después** del lock | Un reintento devuelve la misma respuesta, incluso si llega en paralelo |

**Trade-off.** Se acepta contención en una fila caliente a cambio de no añadir infraestructura; con el volumen de un campus es la opción más simple que cumple. Detalle completo en [`docs/adr/ADR-aceptacion-exclusiva-oferta.md`](docs/adr/ADR-aceptacion-exclusiva-oferta.md).

### ADR-2 · Alta disponibilidad con un único escritor: lease + fencing token (ESC-18)

**Escenario.** Cae la instancia principal de Reparto con entregas en curso. Por la **misma URL pública**, el sistema debe seguir atendiendo consultas **y escrituras** en ≤ 60 s, sin perder estados confirmados (RPO = 0).

**Decisión.** Redundancia pasiva (*warm standby*) con dos instancias de la misma imagen sobre la misma base de datos, y una garantía fuerte de **un solo escritor a la vez**:

```mermaid
flowchart TB
    C[Cliente] --> GW

    subgraph GW["nginx"]
        RD["upstream lectura<br/>GET /deliveries, /tracking"]
        WR["upstream escritura<br/>todo lo demás"]
    end

    subgraph P["delivery-primary"]
        P3[":3003 lectura (siempre)"]
        P13[":3013 escritura<br/>(solo con lease)"]
    end
    subgraph S["delivery-backup"]
        S3[":3003 lectura (siempre)"]
        S13[":3013 escritura<br/>(cerrado sin lease)"]
    end

    RD --> P3
    RD -. si falla .-> S3
    WR --> P13
    WR -. conexión rechazada → siguiente .-> S13

    subgraph DB["PostgreSQL"]
        L["service_leases<br/>holder · fencing_token · expires_at"]
        T["trigger enforce_write_fence<br/>en todas las tablas del esquema"]
    end

    P13 --> T
    S13 --> T
    T --> L
```

| Pieza | Papel |
|---|---|
| **Lease** en `service_leases` | El dueño lo renueva cada 1 s; dura 6 s. Nadie se lo quita a un dueño que sigue renovando. El principal tiene prioridad (el respaldo espera 2 s de gracia). |
| **Fencing token** | Sube con cada cambio de dueño. Cada transacción de escritura lo fija en la sesión, y un **trigger de PostgreSQL** rechaza (`WRITE_FENCED`) cualquier escritura con un token viejo. Así, aunque un principal "zombi" vuelva a la vida, la base de datos no le deja escribir. |
| **Puerto de escritura separado** | `:3013` solo se abre con el lease, por lo que nginx detecta al escritor por la conexión, **sin reenviar nunca un POST ya enviado** (no se usa `non_idempotent`). |
| **Tareas de fondo** | Outbox, barrido de ofertas y consumidores solo corren en el dueño del lease. Un evento republicado tras un traspaso se descarta por la inbox. |

**Resultados medidos en la EC2** (evidencia en [`docs/esc18-disponibilidad-reparto.md`](docs/esc18-disponibilidad-reparto.md)):

| Medida | Objetivo | Resultado |
|---|---|---|
| Lectura recuperada tras `docker stop` del principal | ≤ 60 s | **1,5 s** |
| Escritura recuperada desde el respaldo | ≤ 60 s | **4,1 s** |
| Caída abrupta (`docker kill`, medido en local) | ≤ 60 s | **8,8 s** |
| Estados confirmados perdidos | 0 | **0** (mismo ID, historial intacto, una sola transición) |
| Principal reiniciado intenta escribir | rechazado | `503 NOT_LEASE_HOLDER` y `WRITE_FENCED` |

**Trade-off.** Elegimos lease en la base de datos en lugar de un coordinador externo (etcd, ZooKeeper) porque PostgreSQL ya es la fuente de verdad: el fencing se aplica exactamente donde ocurren las escrituras. El costo es que PostgreSQL y la EC2 siguen siendo puntos únicos de falla, lo que está documentado fuera del alcance del escenario.

### Otras decisiones transversales

- **Base de datos por servicio con roles separados:** cada servicio solo puede tocar su esquema; la integración pasa siempre por API o eventos.
- **Contratos primero:** OpenAPI y JSON Schema versionados, con un validador (`npm run contracts:events`) que contrasta los eventos reales del outbox con su esquema.
- **Auditoría append-only:** un trigger impide `UPDATE`/`DELETE` sobre `audit_logs`.
- **Seguridad del OTP de entrega:** Pedidos guarda solo hash + salt + copia cifrada; Reparto lo valida por un endpoint interno con JWT de servicio, con bloqueo tras 5 intentos.
- **Observabilidad básica:** logs JSON estructurados, `correlationId` propagado entre HTTP y eventos, `/health/live`, `/health/ready` y `/health/writer`, y la cabecera `X-Delivery-Instance` para ver qué instancia respondió.

---

## 5. Atributos de calidad y evidencia

| Escenario | Atributo | Táctica | Evidencia |
|---|---|---|---|
| ESC-17 | Consistencia / concurrencia | Locks pesimistas, UPDATE condicional, índices únicos, idempotencia | `npm run demo:adr` → 200/409, 1 solo `delivery.assigned` ([evidencia](docs/evidencia)) |
| ESC-18 | Disponibilidad | Redundancia pasiva, lease, fencing token, failover en gateway | `npm run demo:esc18`, ejecutado en la EC2 y con la app Flutter |
| ESC-REP-TRAZ-01 | Trazabilidad | Historial por entrega con actor, auditoría inmutable | `GET /deliveries/:id/tracking` con `actorLabel` |
| ESC-REP-USAB-01 | Usabilidad | Ofertas con vigencia y motivo explícito de no elegibilidad | Script de demo de dos ofertas |
| RF4.3 / RF4.4 / RF4.10 | Funcionalidad | Búsqueda por rondas con radio creciente y `SIN_REPARTIDOR` | `offer-rounds.spec.ts` |

Pruebas de `delivery-service`:

| Tipo | Archivos |
|---|---|
| Unitarias | `delivery.service`, `search-policy`, `otp-validator`, `instance-role`, `rabbitmq-health` |
| Integración (PostgreSQL real) | `delivery.concurrency` (carreras de aceptación), `offer-rounds`, `writer-lease.fencing` (un escritor, token creciente, rechazo del token viejo, traspaso ordenado) |

---

## 6. Stack y estructura del repositorio

**Stack:** Node.js 22 · TypeScript · Express · Knex · Zod · PostgreSQL 16 · RabbitMQ 3.13 · nginx · Docker Compose · Jest · desplegado en AWS EC2. Cliente móvil en Flutter (repositorio aparte).

```
.
├── backend/
│   ├── shared/                  # librería común: outbox, RabbitMQ, auth, errores, logs, idempotencia
│   └── servicios/
│       ├── user-service/
│       ├── catalog-service/
│       ├── order-service/
│       └── delivery-service/    # ← nuestro servicio
├── contratos/
│   ├── apis/                    # OpenAPI v1 por servicio
│   └── eventos/                 # JSON Schema de cada evento
├── infra/docker/                # nginx del gateway, init de PostgreSQL (esquemas y roles)
├── docs/                        # ADR, escenarios, despliegue, evidencias
├── scripts/                     # demos reproducibles y validación de contratos
├── docker-compose.yml           # entorno local
└── docker-compose.prod.yml      # override de producción (solo el gateway expuesto, secretos obligatorios)
```

---

## 7. Cómo ejecutarlo

Requisitos: Docker con Compose ≥ 2.24 y Node.js 22.

```bash
cp .env.example .env
npm install
docker compose up -d --build          # Postgres, RabbitMQ, 4 servicios, respaldo de Reparto y gateway
curl localhost:3001/health
```

Calidad y demos:

```bash
npm run build && npm run lint
npm run test:unit
npm run test:integration              # requiere la pila levantada (usa una base de pruebas)
npm run demo:adr                      # carrera de aceptación exclusiva (ESC-17)
npm run demo:esc18                    # failover de Reparto con lease y fencing (ESC-18)
npm run contracts:events              # valida los eventos del outbox contra sus esquemas
```

Producción: `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build` (ver [`docs/despliegue-ec2.md`](docs/despliegue-ec2.md)).

---

## 8. Limitaciones conocidas

Documentarlas es parte del trabajo de arquitectura:

- Todo corre en **una sola EC2**: PostgreSQL, RabbitMQ y la máquina son puntos únicos de falla. El ESC-18 cubre la caída del proceso de Reparto, no la de la infraestructura.
- Durante el traspaso del lease (≈ 3 s con apagado ordenado, ≈ 9 s con caída abrupta) las escrituras reciben 502/504; el cliente consulta el estado antes de reintentar.
- Sin HTTPS, CI/CD ni logs centralizados; la pasarela de pago es simulada.
- La meta de 99,5 % de disponibilidad requiere una sonda externa continua; lo medido es el tiempo de recuperación.
- Diseñada pero no implementada: la política de retención del outbox y la inbox ([propuesta](docs/propuesta-retencion-idempotencia-inbox.md)).
