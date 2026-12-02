# Demo manual — comprador → cafetería → repartidor

> **Solo desarrollo.** Usuarios, contraseñas, pasarela de pago falsa y OTP `482913` existen
> únicamente en el entorno local. Los datos que crean los scripts llevan la marca `[DEV]`.

| Rol | Dispositivo | Cliente | Cuenta |
|---|---|---|---|
| Comprador | Celular físico (misma red Wi-Fi que la PC) | App Flutter | `carlos@aloe.ulima.edu.pe` / `Demo1234!` |
| Encargado de `caf-central` | PC | Panel web `npm run demo:encargado-web` (o `scripts/demo/encargado.ps1`) | `encargado@ulima.edu.pe` / `Demo1234!` |
| Repartidor | Emulador Android en la PC | App Flutter | `alex@aloe.ulima.edu.pe` / `Demo1234!` |
| Repartidor 2 (opcional, para el 409) | — | API | `lucia@aloe.ulima.edu.pe` / `Demo1234!` |

El gateway local sirve **HTTP** en el puerto 3001 (no HTTPS). La app debe ejecutarse con
`API_BASE_URL` en `http://...`; con `https://` cada petición termina en "la solicitud tardó demasiado".

## 0. Preparación en la PC (una vez, antes de presentar)

```powershell
cd C:\Users\mocai\Documents\arqui262-grupo2-backend
docker compose up -d --build user-service catalog-service order-service delivery-service api-gateway
docker compose restart api-gateway        # nginx re-resuelve los contenedores
docker compose ps                         # todo "Up"; postgres y rabbitmq "healthy"

# Libera a los dos repartidores (solo por API), los deja DISPONIBLE y vacía sus bandejas.
npm run demo:prepare-offer -- --solo-repartidores

# Comprueba la consola del encargado
.\scripts\demo\encargado.ps1 -Accion login
```

IP de la PC en la red Wi-Fi (usada por el celular): `ipconfig` → adaptador Wi-Fi → IPv4
(en la última verificación: `10.184.206.72`).

## 1. Celular (comprador)

```powershell
# desde el repo del front, con el celular conectado por USB y en la misma Wi-Fi
flutter run -d <id-del-celular> --dart-define=API_BASE_URL=http://10.184.206.72:3001
```

1. Antes de abrir la app, en el navegador del celular abrir `http://10.184.206.72:3001/health`.
   Debe responder `{"status":"ok",...}`. Si no carga, el firewall de Windows bloquea el puerto 3001.
2. Iniciar sesión como **comprador** (si había una sesión previa, cerrar sesión y volver a entrar).
3. Cafetería Central → agregar **Café americano** (u otro producto) al carrito.
4. Checkout con **DELIVERY** y punto **Pabellón V**.
5. Pagar (cualquier token aprueba; `tok_declined` muestra el rechazo `402`).
6. El pedido queda **PAGADO** y la app muestra el **código de entrega (OTP)**. Dejar esa pantalla abierta.

## 2. PC (encargado)

### Opción A: panel web (recomendada para presentar)

El gateway lo sirve en `http://<host>:3001/cocina/` (en el servidor: `http://<IP-ESTATICA>:3001/cocina/`).
En local también puede levantarse aparte:

```powershell
npm run demo:encargado-web      # deja esta terminal abierta
# abrir http://localhost:4000 en el navegador de la PC -> "Entrar" (credenciales precargadas)
```

Tablero de tres columnas que se actualiza cada 3 s: **Nuevos (pagados)** → **En preparación** →
**Listos**. Cuando llega un pedido pagado aparece resaltado con un aviso; los botones
"Empezar a preparar" y "Listo para reparto" (o "Listo para recojo") llaman a la misma API que el
script. Solo escucha en `localhost` y reenvía `/api/*` al gateway (sin CORS ni acceso a PostgreSQL).

### Opción B: PowerShell

```powershell
.\scripts\demo\encargado.ps1 -Accion listar      # aparece el pedido PAGADO
.\scripts\demo\encargado.ps1 -Accion preparar    # el PAGADO más antiguo -> EN_PREPARACION
.\scripts\demo\encargado.ps1 -Accion listo       # el EN_PREPARACION más antiguo -> LISTO_PARA_REPARTO
# o con id explícito: -PedidoId ord-...
```

Equivalente con la API directa:

```http
GET   /api/v1/cafeterias/caf-central/orders
PATCH /api/v1/orders/{id}/kitchen-status   {"status":"EN_PREPARACION"}
PATCH /api/v1/orders/{id}/kitchen-status   {"status":"LISTO_PARA_REPARTO"}
```

`LISTO_PARA_REPARTO` registra el historial y crea en el outbox `order.ready_for_delivery`, que se
publica en RabbitMQ. delivery-service lo consume una sola vez (inbox por `eventId`) y crea la entrega
`BUSCANDO_REPARTIDOR` y la oferta `PENDING` vigente durante 30 min.

## 3. Emulador (repartidor)

```powershell
flutter run -d emulator-5554 --dart-define=API_BASE_URL=http://10.0.2.2:3001
```

1. Iniciar sesión como **repartidor** y pasar a **modo repartidor**.
2. La bandeja (`GET /api/v1/delivery-offers`, PENDING por defecto) muestra la oferta en segundos.
3. **Aceptar**: una sola asignación, el repartidor queda `OCUPADO`, se emite `delivery.assigned` y el
   seguimiento queda disponible (en el celular, el pedido muestra el seguimiento).
4. **Recoger** → **Iniciar trayecto** → **Confirmar** ingresando el OTP que muestra el celular.
5. La entrega pasa a `ENTREGADO`; order-service consume `delivery.delivered` y el pedido del
   celular pasa a **COMPLETADO**.

Un OTP incorrecto devuelve `400 INVALID_OTP` y suma un intento. `482913` **no** sirve para pedidos
reales; solo para entregas sembradas sin pedido.

## 4. Momento ADR (opcional): exclusividad 200/409

Mientras la oferta está PENDING, se puede mostrar que un segundo repartidor pierde:

```powershell
npm run demo:adr        # carrera concurrente reproducible con evidencia en docs/evidencia/
```

O, tras aceptar en el emulador, intentar aceptar la misma oferta como Lucía (`lucia@aloe.ulima.edu.pe`): `409 OFFER_ALREADY_ASSIGNED`.

## Plan B: oferta lista sin usar el celular

```powershell
npm run demo:prepare-offer
```

Libera a los repartidores, crea un pedido real `[DEV]` (comprador + encargado por API) e imprime
`offerId`, `deliveryId`, `orderId` y el OTP. **No** acepta la oferta.

## Verificación automática de esta guía

```powershell
npm run demo:smoke-encargado
```

Ejecuta los mismos pasos (comprador por API, encargado con `encargado.ps1`, repartidor por API) y
comprueba historial, outbox `order.ready_for_delivery` PUBLISHED, consumo único (inbox), entrega
`BUSCANDO_REPARTIDOR`, oferta `PENDING` vigente, 200/409, `OCUPADO`, `delivery.assigned`, seguimiento,
`ENTREGADO` y `COMPLETADO`. Guarda la evidencia en `docs/evidencia/demo-manual-smoke-*.json`.

## Problemas frecuentes

| Síntoma | Causa | Solución |
|---|---|---|
| "La solicitud tardó demasiado" | `API_BASE_URL` con `https://` o IP equivocada | Usar `http://10.0.2.2:3001` (emulador) o `http://<IP-Wi-Fi>:3001` (celular) |
| El modo repartidor dice que no hay acceso | El JWT no tiene COURIER (rol concedido después del login) | Cerrar sesión y volver a entrar |
| 401 tras cambiar roles | Retirar COURIER revoca las sesiones | Volver a iniciar sesión |
| La bandeja está vacía | Oferta vencida (30 min), aceptada o rechazada por ese repartidor | `encargado.ps1 -Accion listo` con un pedido nuevo, o `npm run demo:prepare-offer` |
| `409 COURIER_HAS_ACTIVE_DELIVERY` / no puede ponerse DISPONIBLE | Entrega anterior sin cerrar | `npm run demo:prepare-offer -- --solo-repartidores` |
| `encargado.ps1` no se ejecuta | Política de ejecución | `powershell -ExecutionPolicy Bypass -File .\scripts\demo\encargado.ps1 -Accion listar` |
