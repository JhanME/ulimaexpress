# Despliegue en un servidor con IP estática (EC2 + Docker Compose)

Primera versión funcional: todo el backend en una sola máquina con Docker Compose y solo el API
Gateway expuesto. No hay HTTPS, balanceador ni base gestionada (eso requiere su propio ADR).

## 1. Instancia y red

- Ubuntu 22.04/24.04, **mínimo 2 GB de RAM** (t3.small; recomendado t3.medium). Con 1 GB la
  compilación de los cuatro servicios se queda sin memoria (añadir swap de 2 GB si no hay otra opción).
- Elastic IP asociada a la instancia.
- **Security Group (entrada):**
  - `22/tcp` solo desde la IP del equipo que administra.
  - `3001/tcp` abierto (API Gateway, usado por las apps).
  - Nada más: PostgreSQL, RabbitMQ y los servicios no deben ser alcanzables desde fuera.
- Docker Engine con el plugin Compose **>= 2.24** (`docker compose version`).

## 2. Primer arranque

```bash
git clone https://github.com/ulima-arqsoft/arqui262-grupo2-backend.git
cd arqui262-grupo2-backend
cp .env.example .env
# Editar .env: valores aleatorios propios (openssl rand -hex 32) para
#   JWT_SECRET, PAYMENT_WEBHOOK_SECRET, OTP_ENCRYPTION_KEY y POSTGRES_PASSWORD.
# Mantener NODE_ENV=development: así se cargan cuentas, cafetería y productos iniciales.

docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
docker compose ps                              # todo Up; postgres y rabbitmq healthy
curl http://localhost:3001/health              # {"status":"ok",...}
curl -I http://localhost:3001/cocina/          # 200: panel del encargado
```

`docker-compose.prod.yml` publica solo el puerto 3001, exige los secretos (si falta uno, Compose no
arranca), desactiva el OTP estático de desarrollo y reinicia los contenedores si se caen.

`POSTGRES_PASSWORD` solo se aplica al crear el volumen por primera vez.

### Correo (Gmail SMTP) para verificación y recuperación

Sin esto, el registro y la recuperación responden `503 MAIL_DELIVERY_FAILED` (las cuentas sembradas
siguen funcionando). Detalle del flujo en `docs/autenticacion-correo.md`.

1. Usar una cuenta de Gmail **dedicada** al proyecto (no personal).
2. En esa cuenta: Gestionar tu cuenta de Google → Seguridad → activar la **verificación en 2 pasos**.
3. Seguridad → **Contraseñas de aplicaciones** (o https://myaccount.google.com/apppasswords) →
   crear una llamada `UL Express`. Google muestra 16 letras: copiarlas **sin espacios**.
4. En el servidor, añadir al `.env` (solo ahí; nunca en el repositorio):

   ```bash
   cat >> .env <<'EOF'
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=<cuenta-dedicada>@gmail.com
   SMTP_PASSWORD=<contraseña-de-aplicacion-sin-espacios>
   SMTP_FROM="UL Express <cuenta-dedicada@gmail.com>"  # sustituir la cuenta
   EOF
   chmod 600 .env
   ```

5. Recrear user-service y comprobar la conexión (no envía correos):

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d user-service
   docker compose logs user-service | grep -E "Mail transport|SMTP"
   # esperado: "Mail transport: smtp" y "SMTP connection verified"
   # "SMTP connection check failed" con reason EAUTH = contraseña de aplicación incorrecta
   ```

6. Prueba real: registrar un correo institucional propio desde la app o con
   `curl -X POST http://localhost:3001/api/v1/auth/register -H 'content-type: application/json' -d '{"fullName":"Prueba","email":"<tu-correo>@aloe.ulima.edu.pe","password":"Prueba1234"}'`
   y revisar la bandeja (y la carpeta de spam).

EC2 bloquea la salida por el puerto 25, pero no por 587, que es el que usa Gmail. Gmail admite unos
500 envíos al día por cuenta.

## 3. Actualizar

```bash
git pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
docker compose restart api-gateway             # nginx vuelve a resolver los contenedores
```

### Respaldo de delivery-service (ESC-18)

`docker compose ps` muestra además `ulexpress-delivery-service-backup`. Solo escribe la instancia que
tiene el lease en PostgreSQL. Tras `up -d`, comprobar que sea el principal:
`docker exec ulexpress-delivery-service wget -qO- http://127.0.0.1:3003/health/writer` (`"writer":true`).
Si responde 503, ejecutar `docker restart ulexpress-delivery-service-backup`. Demo, comandos y
alcance en `docs/esc18-disponibilidad-reparto.md`.

## 4. Clientes

| Cliente | Configuración |
|---|---|
| App Flutter (celular / emulador) | `--dart-define=API_BASE_URL=http://<IP-ESTATICA>:3001` |
| Panel del encargado | Navegador: `http://<IP-ESTATICA>:3001/cocina/` (lo sirve el propio gateway) |
| PowerShell del encargado | `.\scripts\demo\encargado.ps1 -Accion listar -Base http://<IP-ESTATICA>:3001/api/v1` |
| `demo:prepare-offer` (en la PC) | `$env:GATEWAY_URL='http://<IP-ESTATICA>:3001'; npm run demo:prepare-offer` |

Los scripts que leen PostgreSQL para mostrar evidencia (`demo:smoke-encargado`, `demo:adr`,
`demo:phase3`) se ejecutan en el servidor, porque usan `docker exec` contra el contenedor.

## 5. Riesgos conocidos de esta versión

- Las cuentas iniciales (incluida `admin@ulima.edu.pe`) tienen contraseñas que están en el repositorio.
- Tráfico HTTP sin cifrar. Un APK *release* de Android bloquea HTTP plano por defecto
  (`flutter run` en debug sí lo permite).
- Pasarela de pago falsa: cualquier token aprueba (`tok_declined` rechaza).
- Sin copias de seguridad de PostgreSQL: el volumen `pgdata` vive solo en el disco de la instancia.
