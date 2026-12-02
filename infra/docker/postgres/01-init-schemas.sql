-- Inicialización de esquemas lógicos y credenciales aisladas por servicio (ADR-CON-03 / 4.6.3)
-- Ningún servicio tiene permisos sobre el esquema de otro servicio.

-- 1. user-service
CREATE USER user_svc WITH PASSWORD 'user_svc_dev_pass';
CREATE SCHEMA IF NOT EXISTS esquema_usuarios AUTHORIZATION user_svc;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA esquema_usuarios TO user_svc;
ALTER ROLE user_svc SET search_path TO esquema_usuarios;

-- 2. catalog-service
CREATE USER catalog_svc WITH PASSWORD 'catalog_svc_dev_pass';
CREATE SCHEMA IF NOT EXISTS esquema_catalogo AUTHORIZATION catalog_svc;
GRANT USAGE ON SCHEMA esquema_catalogo TO catalog_svc;
ALTER ROLE catalog_svc SET search_path TO esquema_catalogo;

-- 3. order-service
CREATE USER order_svc WITH PASSWORD 'order_svc_dev_pass';
CREATE SCHEMA IF NOT EXISTS esquema_pedidos AUTHORIZATION order_svc;
GRANT USAGE ON SCHEMA esquema_pedidos TO order_svc;
ALTER ROLE order_svc SET search_path TO esquema_pedidos;

-- 4. delivery-service
CREATE USER delivery_svc WITH PASSWORD 'delivery_svc_dev_pass';
CREATE SCHEMA IF NOT EXISTS esquema_reparto AUTHORIZATION delivery_svc;
GRANT USAGE ON SCHEMA esquema_reparto TO delivery_svc;
ALTER ROLE delivery_svc SET search_path TO esquema_reparto;

-- 5. communication-support-service
CREATE USER communication_svc WITH PASSWORD 'communication_svc_dev_pass';
CREATE SCHEMA IF NOT EXISTS esquema_comunicacion AUTHORIZATION communication_svc;
GRANT USAGE ON SCHEMA esquema_comunicacion TO communication_svc;
ALTER ROLE communication_svc SET search_path TO esquema_comunicacion;
