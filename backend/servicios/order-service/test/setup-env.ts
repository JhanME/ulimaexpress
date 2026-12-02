// Valores por defecto para ejecutar pruebas de integración desde el host contra el
// PostgreSQL de Docker Compose (puerto publicado 5432). Solo se aplican si no existen.
process.env.JWT_SECRET ??= 'dev-super-secret-change-in-production-min-32-chars';
process.env.DB_HOST ??= 'localhost';
// Base de pruebas separada: nunca se reinicia la base de desarrollo/demo (ulexpress).
process.env.DB_NAME ??= 'ulexpress_test';
process.env.NODE_ENV ??= 'test';
process.env.PAYMENT_WEBHOOK_SECRET ??= 'dev-payment-webhook-secret-change-me';
process.env.OTP_ENCRYPTION_KEY ??= 'dev-otp-encryption-key-change-in-production-32+';
