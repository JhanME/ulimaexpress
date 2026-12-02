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

## 3. Actualizar

```bash
git pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
docker compose restart api-gateway             # nginx vuelve a resolver los contenedores
```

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
