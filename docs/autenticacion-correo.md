# Autenticación: registro, verificación por correo, login y recuperación

Contrato: `contratos/apis/user-api.v1.yaml` (v1.2.0). `/api/v1` es canónico; `/api` es un alias
temporal (el Flutter actual solo usa `POST /api/auth/login`).

## Flujo

```
POST /auth/register {fullName, email, password}
   → cuenta PENDIENTE_VERIFICACION (rol STUDENT) + código de 6 dígitos por correo
POST /auth/verify {email, code}            → cuenta ACTIVO
POST /auth/login {email, password}         → JWT en la respuesta + sesión persistente (jti)
POST /auth/logout | DELETE /auth/sessions  → revoca la sesión actual | todas
```

Recuperación: `POST /auth/password/forgot {email}` → código por correo →
`POST /auth/password/reset {email, code, newPassword}` → contraseña nueva y todas las sesiones revocadas.
Reenvío del código de verificación: `POST /auth/verification/resend {email}`.

**El JWT nunca viaja por correo**: el correo solo lleva el código; el JWT sale únicamente en la
respuesta de `/auth/login`.

## Reglas

| Tema | Regla |
|---|---|
| Dominio | Exactamente `ulima.edu.pe` o `aloe.ulima.edu.pe` tras trim + minúsculas; cualquier otro → `400 INVALID_INSTITUTIONAL_EMAIL`. El dominio no concede roles: el registro público solo da `STUDENT`. |
| Unicidad | Sin distinguir mayúsculas (índice `uq_users_email_lower`). |
| Contraseña | 8–128 caracteres con al menos una letra y un número (registro y reset). |
| Código | 6 dígitos (`crypto.randomInt`), solo se guarda su HMAC, 15 min, 5 intentos, un solo uso. Emitir uno nuevo invalida el anterior del mismo propósito. Consumo con UPDATE condicional en transacción (dos peticiones simultáneas: solo una gana). |
| Verificación | Correo + propósito + código vigente; nunca solo el código. Errores: `INVALID_CODE`, `CODE_EXPIRED`, `CODE_ATTEMPTS_EXCEEDED` (400), `EMAIL_ALREADY_VERIFIED` (409). |
| Reenvío / recuperación | Respuesta 202 genérica exista o no la cuenta. Límite por correo (aunque no exista): 60 s entre envíos; 4 envíos de verificación por hora (registro + 3 reenvíos) y 3 de recuperación por hora → `429` + `Retry-After`. |
| Login | Credenciales incorrectas o correo inexistente → `401 INVALID_CREDENTIALS` (mismo mensaje y mismo tiempo, con hash ficticio). `403 ACCOUNT_NOT_VERIFIED` / `ACCOUNT_DISABLED` solo con la contraseña correcta. Límite: 5 fallos por correo y 20 por IP en 15 min → `429 LOGIN_RATE_LIMITED` + `Retry-After`. |
| Correo caído | `503 MAIL_DELIVERY_FAILED` sin detalles del proveedor; la cuenta queda pendiente y puede pedir otro código. |
| Logs y auditoría | Nunca contraseña, JWT, código, correo ni credenciales SMTP. Auditoría: `USER_REGISTERED`, `EMAIL_VERIFIED`, `VERIFICATION_CODE_RESENT`, `CODE_ATTEMPT_FAILED`, `LOGIN_FAILED`, `PASSWORD_RESET_REQUESTED`, `PASSWORD_RESET`, `MAIL_DELIVERY_FAILED`. |

Claims del JWT: `sub`, `roles`, `fullName`, `jti`, `iat`, `exp`. `fullName` se mantiene porque
delivery-service lo usa para nombrar el perfil del repartidor que ve el comprador.

## Persistencia (migración `003_auth_codes_and_rate_limits`)

- `verification_tokens`: + `purpose` (`EMAIL_VERIFICATION` | `PASSWORD_RESET`), `attempts`,
  `max_attempts`. Equivalencias: `token_hash` = codeHash, `used_at` = consumedAt,
  `created_at` = lastSentAt (cada envío crea un código). Invalida los códigos previos a la migración.
- `auth_rate_limit_events (scope, key_hash, created_at)`: la clave es un HMAC del correo o la IP
  (no se guardan en claro). user-service purga cada hora los eventos de más de 24 h.

## Transporte de correo (`MAIL_TRANSPORT`)

| Valor | Uso |
|---|---|
| `smtp` (por defecto si hay `SMTP_HOST`) | `SmtpMailSenderAdapter` (nodemailer). Puerto 587 + STARTTLS obligatorio, o 465 con `SMTP_SECURE=true`. |
| `disabled` (por defecto sin `SMTP_HOST`) | Todo envío falla → `503 MAIL_DELIVERY_FAILED`. Las cuentas sembradas siguen funcionando. |
| `console` | Solo con `NODE_ENV=development` y explícito: escribe el código en el log. Para probar en local, nunca en el servidor. |

Probar en local sin Gmail:

```powershell
$env:MAIL_TRANSPORT='console'; docker compose up -d user-service; docker compose restart api-gateway
docker compose logs user-service | Select-String "codigo de"
```
