-- Base de datos SOLO PARA PRUEBAS DE INTEGRACIÓN (ulexpress_test).
-- Mismos esquemas y roles aislados que la base de desarrollo, pero separada: las pruebas
-- reinician sus tablas con TRUNCATE sin tocar los datos ni la auditoría de la demo (ulexpress).
-- Idempotente: se ejecuta en volúmenes nuevos (docker-entrypoint-initdb.d) y, en volúmenes
-- existentes, con `npm run db:test:init`.
SELECT 'CREATE DATABASE ulexpress_test'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'ulexpress_test')\gexec

\connect ulexpress_test

REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS esquema_usuarios AUTHORIZATION user_svc;
CREATE SCHEMA IF NOT EXISTS esquema_catalogo AUTHORIZATION catalog_svc;
CREATE SCHEMA IF NOT EXISTS esquema_pedidos AUTHORIZATION order_svc;
CREATE SCHEMA IF NOT EXISTS esquema_reparto AUTHORIZATION delivery_svc;
CREATE SCHEMA IF NOT EXISTS esquema_comunicacion AUTHORIZATION communication_svc;
