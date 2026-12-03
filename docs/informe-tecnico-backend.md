# Informe técnico del backend UL Express, base para los capítulos 8–11

- **Fecha:** 2026-12-03
- **Alcance:** solo lectura. Para elaborarlo no se modificó ningún archivo del repositorio ni se hizo commit.
- **Fuente:** el código del repositorio. Lo marcado como **[sesión]** son ejecuciones o salidas del servidor observadas durante la sesión de trabajo y no guardadas en el repositorio.
- **Exclusiones:** no incluye secretos, contraseñas, tokens, códigos OTP ni contenido de `.env`.

---

## 1. Git

| Dato | Valor |
|---|---|
| Rama actual | `feat/auth-email-verification` |
| Commit | `96187b65899ccab3d8ecff6da5bc4705d494ab39` |
| Worktree | limpio, salvo `ulexpress-backend-agent/` sin seguimiento (no forma parte del backend) |
| `origin/feat/auth-email-verification` | `96187b6`, igual a HEAD |
| `origin/main` | `068b00b`, el merge del PR #3 (feat/demo-manual-ofertas) |
| `publico/main` (JhanME/ulimaexpress) | `96187b6`, igual a HEAD; es la versión desplegada en AWS |

**Relación con `main`:** el punto común con `origin/main` es `af8be98`. La rama lleva 4 commits que `origin/main` no tiene:
- `306741c` panel en `/cocina/`;
- `ed9a3d5` reintentos de RabbitMQ;
- `4053daa` autenticación por correo;
- `96187b6` panel `/admin/`.

`origin/main` solo añade los commits de merge. No hay ningún PR abierto hacia `main`.

---

## 2. Servicios ejecutables

| Servicio | Tecnología | Puerto | Responsabilidad | Datos propios | Health | Depende de | Estado |
|---|---|---|---|---|---|---|---|
| user-service | Node 22, TypeScript, Express, Knex, Zod, nodemailer | 3002 | Registro, verificación, login/JWT, sesiones, recuperación, roles, solicitudes COURIER, auditoría | esquema `esquema_usuarios`, rol de base `user_svc` | `/health`, `/health/live`, `/health/ready` (PG + Rabbit) | PostgreSQL, RabbitMQ, SMTP | Implementado |
| catalog-service | Igual (sin mail) | 3004 | Cafeterías, categorías, productos, precios e historial, disponibilidad, validación por lotes (interna) | `esquema_catalogo`, `catalog_svc` | igual | PostgreSQL, RabbitMQ, user-service | Implementado |
| order-service | Igual | 3005 | Carrito, cotización, checkout, pago (pasarela falsa), estados de cocina, código de entrega, cancelación | `esquema_pedidos`, `order_svc` | igual | PostgreSQL, RabbitMQ, catalog-service | Implementado; el pago es simulado |
| delivery-service | Igual | 3003 | Perfil del repartidor, disponibilidad, ofertas, aceptación exclusiva, recogida, trayecto, ubicación, confirmación con OTP, abandono, incidencias | `esquema_reparto`, `delivery_svc` | igual | PostgreSQL, RabbitMQ, order-service | Implementado |
| api-gateway | nginx 1.27-alpine | 3001 (público) | Enrutado `/api` y `/api/v1`, paneles `/cocina/` y `/admin/` | — | `/health` (redirige solo a delivery) | los 4 servicios | Implementado |
| PostgreSQL | postgres:16-alpine | 5432 (interno en prod) | Un esquema y un rol por servicio | volumen `pgdata` | `pg_isready` | — | Implementado |
| RabbitMQ | rabbitmq:3.13-management-alpine | 5672 y 15672 (internos en prod) | Exchange `ulexpress.events` | volumen `rabbitmqdata` | `check_port_connectivity` | — | Implementado |

- **Health en Compose:** solo PostgreSQL y RabbitMQ tienen `healthcheck`; los servicios Node no tienen ninguno.
- **Mensajería:** todos los servicios publican eventos con un outbox transaccional (`OutboxDispatcher`). Los consumidores reintentan al arrancar y se reconectan (`startConsumerWithRetry`, `backend/shared/src/messaging/rabbitmq.ts`).

---

## 3. Autenticación (user-service)

- **Registro institucional:** `POST /auth/register {fullName, email, password}`.
  - Responde 201 con `{userId, status: PENDIENTE_VERIFICACION}` y crea la cuenta solo con el rol `STUDENT`.
  - La contraseña debe tener entre 8 y 128 caracteres, con al menos una letra y un número.
- **Dominios:** solo `ulima.edu.pe` y `aloe.ulima.edu.pe`, comparados de forma exacta tras quitar espacios y pasar a minúsculas. El resto se rechaza con 400 `INVALID_INSTITUTIONAL_EMAIL`. La función es `isInstitutionalEmail` en `user.entity.ts`.
- **Unicidad del correo:** sin distinguir mayúsculas, con el índice `uq_users_email_lower`.
- **Verificación:** `POST /auth/verify {email, code}`.
  - El código tiene 6 dígitos (`crypto.randomInt`) y solo se guarda su HMAC-SHA256, que incluye el propósito y el usuario. Vale 15 minutos, admite 5 intentos y es de un solo uso.
  - Se consume con un UPDATE condicional dentro de una transacción.
  - Errores: `INVALID_CODE`, `CODE_EXPIRED` y `CODE_ATTEMPTS_EXCEEDED` (400); `EMAIL_ALREADY_VERIFIED` (409).
- **Gmail SMTP:** `SmtpMailSenderAdapter` (nodemailer 10.6.3) por el puerto 587 con STARTTLS obligatorio.
  - `MAIL_TRANSPORT` admite `smtp`, `console` o `disabled`. `console` solo funciona con `NODE_ENV=development`; sin `SMTP_HOST` el envío queda deshabilitado.
  - Si el correo falla: 503 `MAIL_DELIVERY_FAILED`, sin detalles del proveedor.
- **Reenvío:** `POST /auth/verification/resend {email}` responde siempre 202 genérico. Invalida el código anterior y reinicia los intentos.
- **Login y JWT:** `POST /auth/login`.
  - Devuelve `{accessToken, tokenType, expiresIn, user{id, fullName, email, roles, courierEnabled}}`.
  - El JWT es HS256 con los claims `sub`, `roles`, `fullName`, `jti`, `iat`, `exp`. Dura 3600 s por defecto en Compose.
  - Errores:
    - 401 `INVALID_CREDENTIALS`, genérico; usa un hash ficticio para que el tiempo de respuesta sea el mismo.
    - 403 `ACCOUNT_NOT_VERIFIED` o `ACCOUNT_DISABLED`, solo si la contraseña es correcta.
- **Sesiones y revocación:**
  - Tabla `sessions`, una fila por `jti`.
  - `POST /auth/logout` cierra la sesión actual y `DELETE /auth/sessions` cierra todas.
  - El middleware rechaza los `jti` revocados.
  - Quitar el rol COURIER o restablecer la contraseña revoca todas las sesiones.
- **Recuperación:**
  - `POST /auth/password/forgot` responde siempre 202 genérico y solo envía código a cuentas `ACTIVO`.
  - `POST /auth/password/reset {email, code, newPassword}` cambia la contraseña, consume el código y revoca las sesiones en una sola transacción.
- **Límites de uso:** tabla `auth_rate_limit_events`, con la clave guardada como HMAC del correo o la IP. Si se superan, responde 429 con la cabecera `Retry-After`.

  | Acción | Límite |
  |---|---|
  | Envío de código de verificación | 60 s entre envíos y 4 por hora |
  | Envío de código de recuperación | 60 s entre envíos y 3 por hora |
  | Login fallido, por correo | 5 en 15 min |
  | Login fallido, por IP | 20 en 15 min |

  La IP se toma de `X-Forwarded-For` solo si la petición viene de una red privada (`trust proxy 'loopback, uniquelocal'`).
- **Migraciones:**
  - `001_init_users`: users, sessions, verification_tokens, courier_role_requests, audit_logs y outbox_events.
  - `002_append_only_audit`: un trigger que impide modificar o borrar la auditoría.
  - `003_auth_codes_and_rate_limits`: columnas purpose, attempts y max_attempts; la tabla de límites; y el índice de unicidad por `lower(email)`.
- **Endpoints:** todos bajo `/api/v1`, con el alias `/api`. Son los 8 de autenticación listados arriba; contrato en `contratos/apis/user-api.v1.yaml` v1.2.0.
- **Eventos:** `user.registered`, `user.roles_updated` y `user.courier_role_updated`.
- **Auditoría:** `USER_REGISTERED`, `EMAIL_VERIFIED`, `VERIFICATION_CODE_RESENT`, `CODE_ATTEMPT_FAILED`, `LOGIN_FAILED`, `USER_LOGIN`, `PASSWORD_RESET_REQUESTED`, `PASSWORD_RESET`, `MAIL_DELIVERY_FAILED`.
- **Pruebas:**
  - 27 unitarias y 21 de integración con PostgreSQL real, que cubren los 20 casos obligatorios, incluidas la concurrencia y la ausencia de secretos en logs y respuestas.
  - **[sesión]** Smoke local por el gateway, con 12 pasos: registro, verificación, login, recuperación, revocación y reutilización del código.
- **Gmail real [sesión]:** en AWS se vio:
  - `SMTP connection verified`;
  - `Auth email sent` con el propósito `EMAIL_VERIFICATION`;
  - el usuario informó que verificó la cuenta y pudo entrar.

  **Falta probar con Gmail real:**
  - el código de recuperación (`PASSWORD_RESET`) entregado y usado;
  - los 429 en el servidor;
  - la entregabilidad hacia Microsoft 365 de Ulima (spam).

---

## 4. Rol de repartidor

- **Solicitud:** `POST /users/me/courier-role-request`. Responde 202 `{requestId, status: PENDING}`, o 409 `COURIER_ALREADY_ENABLED` si ya es repartidor.
  - Es idempotente: si ya hay una solicitud pendiente, devuelve esa misma, y un índice único parcial impide tener dos.
- **Tabla:** `courier_role_requests` con los estados `PENDING`, `APPROVED`, `REJECTED` y `SUPERSEDED`.
- **Aprobar o rechazar:** `PATCH /users/:id/courier-role {enabled}`, solo para ADMIN.
  - `enabled: true` añade COURIER y marca la solicitud pendiente como `APPROVED`.
  - `enabled: false` quita el rol, marca la solicitud como `REJECTED` y revoca las sesiones del usuario.
- **Otros endpoints de administración:**
  - `GET /users/courier-role-requests?status=` (ADMIN);
  - `GET /users/:id` (ADMIN o SUPPORT);
  - `PATCH /users/:id/role` y `PATCH /users/:id/status` (ADMIN).
- **Panel de administración:** `/admin/`, una página estática servida por el gateway (`scripts/demo/admin-web/index.html`).
  - El login exige el rol ADMIN.
  - Tiene pestañas de Pendientes, Aprobadas y Rechazadas, y los botones Aprobar, Rechazar y Quitar rol.
- **Evento `user.courier_role_updated`:** sale del outbox de user-service y lo consume delivery-service en la cola `delivery-service.user-events`.
  - Usa una inbox (`inbox_events`) para procesar cada evento una sola vez.
  - Actualiza `couriers.enabled` y, al deshabilitar, pasa `DISPONIBLE` a `NO_DISPONIBLE`.
  - Si el usuario aún no tiene perfil de repartidor, no hace nada: el perfil se crea habilitado la primera vez que usa `GET /couriers/me`, con el `fullName` del JWT.
- **`GET /users/me`:** devuelve `{id, fullName, email, roles, courierEnabled, status}`.
  - **No** expone el estado de la solicitud (`NONE`, `PENDING`, `APPROVED`, `REJECTED`): no existe ese campo.
- **Por qué hay que volver a iniciar sesión:** los roles viajan dentro del JWT y los endpoints de delivery autorizan por esos claims (`requireRoles('COURIER')`). Un token emitido antes de la aprobación no lleva COURIER.
- **Pruebas:**
  - En integración de user-service: solicitud idempotente, aprobación por ADMIN y JWT renovado por login; quitar el rol revoca las sesiones.
  - **[sesión]** Flujo local de solicitud → lista → aprobación → nuevo login con COURIER, y 403 para quien no es administrador.

---

## 5. Cafetería

- **Panel:** `/cocina/`, servido por el gateway (`scripts/demo/encargado-web/index.html`).
  - El login exige el rol `CAFETERIA_STAFF` o `ADMIN`. Además, el backend comprueba que el usuario administre esa cafetería; si no, responde `NOT_CAFETERIA_MANAGER`.
  - Consulta los pedidos cada 3 s.
- **Endpoints:**
  - `GET /cafeterias/:cafeteriaId/orders` y `PATCH /orders/:id/kitchen-status {status}`, ambos para ADMIN o CAFETERIA_STAFF.
- **Estados** (`TRANSITIONS` en `order.entity.ts`):
  - `PAGADO` pasa a `EN_PREPARACION`.
  - `EN_PREPARACION` pasa a `LISTO_PARA_REPARTO` en pedidos DELIVERY o a `LISTO_PARA_RECOJO` en pedidos PICK-UP; la modalidad se valida.
  - Desde `PAGADO` y `EN_PREPARACION` también se puede cancelar.
- **Evento:** al pasar a `LISTO_PARA_REPARTO`, se escribe `order.ready_for_delivery` en el outbox.
  - delivery-service lo consume en la cola `delivery-service.order-events`, con inbox.
  - Crea la entrega `BUSCANDO_REPARTIDOR` y una oferta que vence en 30 min (`OFFER_TTL_MINUTES`); un barrido cada 30 s marca las vencidas.
- **Pruebas:**
  - `scripts/demo/smoke-encargado.mjs` y `docs/evidencia/demo-manual-smoke-1796237049795.json`.
  - **[sesión]** En AWS el recorrido falló al principio porque los consumidores no arrancaban. Se corrigió en `ed9a3d5` y luego se verificó.

---

## 6. Flujo funcional completo

Todos los endpoints van bajo `/api/v1` en el gateway.

1. **Registro:** `POST /auth/register` → 201 y código por correo.
2. **Verificación:** `POST /auth/verify {email, code}` → la cuenta pasa a `ACTIVO`.
3. **Login:** `POST /auth/login` → JWT y sesión.
4. **Catálogo:**
   - `GET /cafeterias`, `/cafeterias/:id/categories` y `/cafeterias/:id/products`;
   - `GET /products/:id`, con precios en céntimos.
5. **Carrito:** `GET/POST/PATCH/DELETE /cart` y `/cart/items`. Solo admite productos de una cafetería (409 `CART_DIFFERENT_CAFETERIA`) y disponibles (409 `PRODUCT_UNAVAILABLE`). El precio lo calcula el servidor.
6. **Checkout:** `POST /orders/checkout` con modalidad DELIVERY y punto de entrega (`GET /delivery-points`), o PICK-UP.
   - Crea el pedido en `PENDIENTE_PAGO` y publica `order.created`.
   - El plazo para pagar es de 7 min; si vence, pasa a `EXPIRADO`.
7. **Pago:** `POST /orders/:id/payments {paymentToken}` con `FakeDeterministicPaymentGateway`.
   - `tok_declined` se rechaza; cualquier otro token se aprueba.
   - También existe el webhook `POST /orders/:id/payment-webhook`, con firma HMAC en `x-signature`.
   - Al pagar, el pedido pasa a `PAGADO`, se publica `order.paid` y se genera el código de entrega: se guardan su hash, su salt y una copia cifrada.
8. **Cafetería:** `PATCH /orders/:id/kitchen-status`, que lleva de `EN_PREPARACION` a `LISTO_PARA_REPARTO`.
9. **Pedido listo:** se publica `order.ready_for_delivery` y delivery crea la entrega y la oferta.
10. **Oferta:** `GET /delivery-offers` (COURIER). El repartidor debe ponerse `DISPONIBLE` con `PATCH /couriers/me/availability`. Puede rechazarla con `POST /delivery-offers/:id/reject`.
11. **Aceptación:** `POST /delivery-offers/:id/accept`, con `Idempotency-Key` opcional. La entrega pasa a `ASIGNADO`, el repartidor a `OCUPADO` y se publica `delivery.assigned` (ver §7).
12. **Recogida:** `PATCH /deliveries/:id/pickup` → `RECOGIDO`.
13. **Trayecto:**
    - `PATCH /deliveries/:id/start` → `EN_CAMINO`;
    - `PUT /couriers/me/location`;
    - el comprador sigue el pedido con `GET /deliveries/:id/tracking`.
14. **OTP:** el comprador ve el código de entrega en `GET /orders/:id`. El repartidor lo envía con `POST /deliveries/:id/confirmation`.
    - delivery lo valida contra order con `POST /internal/v1/orders/:id/delivery-code/verify`, usando un JWT de servicio.
    - Resultados posibles: `VALID`, `INVALID`, `LOCKED` (5 intentos), `ALREADY_USED`, `NOT_FOUND`, `NOT_DELIVERABLE`.
15. **Completado:** la entrega pasa a `ENTREGADO` y se publica `delivery.delivered`. order lo consume en `order-service.delivery-events` y el pedido pasa a `COMPLETADO`.

**Otros caminos:**
- abandono (`/abandonment`, evento `delivery.abandoned`);
- incidencias (`/incident`, evento `delivery.incident_reported`);
- cancelación del pedido (`/orders/:id/cancel`, evento `order.refund_requested`);
- recogida en cafetería (`/orders/:id/pickup-confirmation`).

---

## 7. ADR-FUN-REP-01: aceptación exclusiva de una oferta

**Dónde está:** `docs/adr/ADR-aceptacion-exclusiva-oferta.md`; la implementación es `acceptInTransaction` en `delivery-service/src/infrastructure/repositories/knex-delivery.repository.ts`.

**Cómo funciona,** todo en una sola transacción:
1. `SELECT … FOR UPDATE` sobre la oferta, que pone en fila a los repartidores que compiten por ella.
2. Si viene `Idempotency-Key`, se busca la respuesta guardada después del bloqueo:
   - con la misma oferta, se repite el 200 guardado y se audita `DELIVERY_OFFER_ACCEPT_REPLAYED`;
   - con otra oferta, se rechaza.
3. Validaciones, cada una con su error 409:

   | Código | Motivo |
   |---|---|
   | `OFFER_EXPIRED` | la oferta venció |
   | `OFFER_NOT_AVAILABLE` | la oferta ya no está disponible |
   | `OFFER_REJECTED_BY_COURIER` | el repartidor ya la rechazó |
   | `COURIER_NOT_ELIGIBLE` | el repartidor no está habilitado |
   | `COURIER_NOT_AVAILABLE` | el repartidor no está disponible |
   | `COURIER_HAS_ACTIVE_DELIVERY` | ya tiene una entrega en curso |

   El repartidor también se bloquea con `FOR UPDATE`.
4. UPDATE condicional de la entrega con `status='BUSCANDO_REPARTIDOR' AND courier_id IS NULL`, que la pasa a `ASIGNADO`.
5. Como defensa adicional, dos índices únicos parciales: `uq_deliveries_active_order` y `uq_deliveries_active_courier`.
6. La oferta pasa a `ACCEPTED`, las demás pendientes a `INVALIDATED` y el repartidor a `OCUPADO`.
7. En la misma transacción se escriben `delivery_events`, `audit_logs`, el outbox `delivery.assigned` y la `idempotency_keys` con `response_status 200`.

**Respuestas:** 200 al ganador. El perdedor recibe 409 y su intento se audita fuera de la transacción como `DELIVERY_OFFER_ACCEPT_REJECTED`.

**Cómo reproducirlo:** `npm run demo:adr` (`scripts/demo/adr-accept-race.mjs`). Ya hay tres ejecuciones guardadas en `docs/evidencia/adr-accept-race-*.json`, más la ejecución documentada en el ADR (run `20261202171712`). Además, `delivery.concurrency.spec.ts` tiene 11 pruebas de integración.

---

## 8. Despliegue

- **`docker-compose.yml`:** 7 contenedores `ulexpress-*`.
  - Puertos publicados: 5432, 5672, 15672, 3002, 3004, 3005, 3003 y 3001.
  - El gateway monta `nginx.conf`, `encargado-web` en `/cocina` y `admin-web` en `/admin`.
- **`docker-compose.prod.yml`:**
  - Con `ports: !reset []` solo queda publicado el gateway en el 3001.
  - Exige `JWT_SECRET`, `POSTGRES_PASSWORD`, `OTP_ENCRYPTION_KEY` y `PAYMENT_WEBHOOK_SECRET`; si falta alguno, no arranca.
  - Pone `DEV_STATIC_OTP` vacío, añade `restart: unless-stopped` y mantiene `NODE_ENV=development` a propósito, para que se carguen los datos iniciales.
  - Requiere Docker Compose 2.24 o superior.
- **SMTP:** las variables `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD` y `SMTP_FROM` se leen del `.env` del servidor. En el repositorio solo hay marcadores (`.env.example`).
- **Persistencia:** volúmenes `pgdata` y `rabbitmqdata`. No hay copias de seguridad definidas.
- **Logs:** JSON por stdout (`docker compose logs`), sin centralizar.
- **Health:** `GET /health` en el gateway y `/health/ready` en cada servicio, solo dentro de la red interna en producción.
- **Comandos** (`docs/despliegue-ec2.md`):
  ```bash
  git pull
  docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
  docker compose restart api-gateway
  ```
- **AWS:** el repositorio solo documenta una EC2 con IP pública y Security Group con los puertos 3001 y 22. No hay infraestructura como código.
  - **[sesión]** Servidor `18.220.121.36:3001` con `publico/main`. Se vieron las migraciones aplicadas, `SMTP connection verified` y `Auth email sent`, y el usuario confirmó que funcionan el login y los paneles `/cocina/` y `/admin/`.
- **Sin evidencia de:** HTTPS/TLS, dominio, alta disponibilidad, servicios administrados (RDS, Amazon MQ, SES), CI/CD ni Feature Flags.

---

## 9. Contratos

**OpenAPI:**

| Contrato | Versión |
|---|---|
| `user-api.v1.yaml` | 1.2.0 |
| `delivery-api.v1.yaml` | 1.2.0 |
| `catalog-api.v1.yaml` | 1.0.0 |
| `order-api.v1.yaml` | 1.0.0 |

**Eventos con JSON Schema:** 15 archivos `contratos/eventos/*.v1.json`.

| Evento | Productor | Consumidor |
|---|---|---|
| `order.ready_for_delivery` | order | delivery |
| `user.courier_role_updated` | user | delivery |
| `delivery.delivered` | delivery | order |
| `catalog.*` (4), `order.created`, `order.paid`, `order.status_changed`, `order.refund_requested`, `delivery.assigned`, `delivery.incident_reported` | su servicio | ninguno |

**Desajustes entre contratos y código:**
- Hay esquema pero el código **no publica** `delivery.recogido` ni `delivery.en_camino`.
- El código publica `delivery.abandoned`, `user.registered` y `user.roles_updated`, **pero no tienen esquema**.

**Validación:** `npm run contracts:events` (`scripts/contracts/validate-events.mjs`, con Ajv) valida los payloads reales del outbox contra los esquemas. Necesita la pila levantada y **no se ejecutó en esta sesión**. No hay validación automática de los contratos OpenAPI.

---

## 10. Pruebas

| Comando | Servicio | Pruebas | Resultado | Última ejecución | Tipo |
|---|---|---|---|---|---|
| `npm run test:unit` | user | 27 | pasan | 2026-12-02, sobre 4053daa **[sesión]** | unit |
| | catalog | 8 | pasan | ídem | unit |
| | order | 10 | pasan | ídem | unit |
| | delivery | 8 | pasan | ídem | unit |
| `npm run test:integration` | user | 21 | pasan | ídem, con PostgreSQL real | integration |
| | catalog | 6 | pasan | ídem | integration |
| | order | 11 | pasan | ídem | integration |
| | delivery | 11 | pasan | ídem | integration (concurrencia) |
| `build` / `lint` / `prettier --check` | todos | — | OK | ídem | estática |
| Smoke de autenticación por el gateway | user | 12 pasos | OK | 2026-12-02 **[sesión]** | smoke |
| Flujo de aprobación COURIER | user + `/admin/` | 7 comprobaciones | OK | 2026-12-02/03 **[sesión]** | smoke |
| `npm run demo:adr` | delivery | carrera de aceptación | OK | 2026-12-02 (`docs/evidencia`) | demo |
| `npm run demo:phase3` | catalog + order | flujo completo | OK | 2026-12-02 (`e2e-phase3-20261202.txt`) | demo |
| `npm run smoke` / `demo:smoke-encargado` | fase 2 / cocina | — | OK | `demo-manual-smoke-*.json` | smoke |
| `npm run contracts:events` | todos | — | no ejecutado en esta sesión | — | contrato |

El commit 96187b6 solo cambió HTML, nginx y Compose; no tocó TypeScript, así que no reejecuté las pruebas tras él. No hay CI.

---

## 11. Deuda

- **No implementado:**
  - HTTPS/TLS;
  - pasarela de pago real;
  - notificaciones push o SMS;
  - endpoint para borrar cuentas;
  - estado de la solicitud COURIER en `/users/me`;
  - eventos `delivery.recogido` y `delivery.en_camino`;
  - esquemas para `delivery.abandoned`, `user.registered` y `user.roles_updated`;
  - healthchecks de los servicios Node en Compose;
  - copias de seguridad;
  - CI/CD;
  - logs centralizados.
- **Parcial:**
  - el `/health` del gateway solo comprueba delivery;
  - las ofertas no tienen un emparejamiento inteligente: una oferta visible para los repartidores disponibles, con vencimiento;
  - el pago es simulado;
  - la validación de contratos es manual.
- **Implementado pero no probado en AWS:**
  - recuperación de contraseña con Gmail real;
  - límites 429 en el servidor;
  - `contracts:events`;
  - carrera del ADR en el servidor.
- **Diseñado:** la retención del outbox y la inbox (`docs/propuesta-retencion-idempotencia-inbox.md`).
- **Riesgo productivo:**
  - las cuentas sembradas, incluido ADMIN, tienen contraseñas públicas en el repositorio y siguen activas;
  - producción corre con `NODE_ENV=development`;
  - las credenciales de RabbitMQ son las de desarrollo (sin publicar el puerto);
  - todo corre en una única EC2 sin réplica;
  - en Gmail hay riesgo de spam y un tope de unos 500 correos al día;
  - el `fullName` viaja en el JWT;
  - registro y verificación responden 409, lo que revela qué correos están registrados;
  - hay una vulnerabilidad alta conocida en zod;
  - **[sesión]** dos pedidos en AWS perdieron su evento antes de la corrección `ed9a3d5`; falta decidir si se reprocesa ese outbox.

---

## 12. Archivos de evidencia

- **Arquitectura y despliegue:**
  - `docker-compose.yml`, `docker-compose.prod.yml`, `infra/docker/gateway/nginx.conf`;
  - `infra/docker/postgres/01-init-schemas.sql`, `02-init-test-db.sql`;
  - `docs/despliegue-ec2.md`, `.env.example`.
- **Autenticación:**
  - `backend/servicios/user-service/src/application/services/auth.service.ts`, `src/domain/entities/user.entity.ts`;
  - `src/infrastructure/repositories/knex-user.repository.ts`;
  - `src/infrastructure/mail/smtp-mail-sender.adapter.ts`, `templates.ts`, `console-mail-sender.ts`;
  - `src/config/env.ts`, `src/app.ts`;
  - `src/infrastructure/database/migrations/001…003`;
  - `docs/autenticacion-correo.md`.
- **Roles y paneles:**
  - `user-service/src/api/routes/user.routes.ts`, `src/application/services/user.service.ts`;
  - `scripts/demo/admin-web/index.html`, `scripts/demo/encargado-web/index.html`.
- **Pedidos y pago:**
  - `order-service/src/domain/entities/order.entity.ts`, `src/application/services/order.service.ts`;
  - `src/infrastructure/payment/fake-payment-gateway.ts`, `src/api/routes/order.routes.ts`.
- **Reparto y ADR:**
  - `delivery-service/src/infrastructure/repositories/knex-delivery.repository.ts`;
  - `src/application/services/offer.service.ts`, `src/infrastructure/otp/*.ts`;
  - `src/index.ts` (consumidores);
  - `docs/adr/ADR-aceptacion-exclusiva-oferta.md`, `scripts/demo/adr-accept-race.mjs`, `docs/evidencia/adr-accept-race-*.json`.
- **Mensajería y código compartido:**
  - `backend/shared/src/messaging/rabbitmq.ts`;
  - `backend/shared/src/http/health.router.ts`, `error.middleware.ts`, `src/errors/app-error.ts`.
- **Contratos:** `contratos/apis/*.v1.yaml`, `contratos/eventos/*.v1.json`, `scripts/contracts/validate-events.mjs`.
- **Pruebas y demos:**
  - `backend/servicios/*/test/unit/*.spec.ts`, `*/test/integration/*.spec.ts`;
  - `docs/evidencia/e2e-phase3-20261202.txt`, `demo-manual-smoke-1796237049795.json`;
  - `docs/demo-manual.md`, `docs/fase3-catalogo-pedidos.md`.
