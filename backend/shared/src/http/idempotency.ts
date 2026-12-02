import { Request } from 'express';
import { ValidationError } from '../errors/app-error';

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Lee la cabecera `Idempotency-Key` (opcional) y valida su formato.
 * Devuelve `undefined` si el cliente no la envía, para no romper clientes existentes.
 */
export function readIdempotencyKey(req: Request): string | undefined {
  const raw = req.header('idempotency-key');
  if (raw === undefined) return undefined;
  const key = raw.trim();
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new ValidationError(
      'La cabecera Idempotency-Key debe tener entre 8 y 128 caracteres [A-Za-z0-9._:-].',
      { header: 'Idempotency-Key' },
    );
  }
  return key;
}

/**
 * Trigger SQL reutilizable que vuelve append-only una tabla de auditoría:
 * cualquier UPDATE o DELETE es rechazado por PostgreSQL, sin importar el código de aplicación.
 */
export const APPEND_ONLY_FUNCTION_SQL = `
CREATE OR REPLACE FUNCTION forbid_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs es append-only: % no permitido', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;
`;

export function appendOnlyTriggerSql(table: string): string {
  return `
CREATE TRIGGER trg_${table}_append_only
BEFORE UPDATE OR DELETE ON ${table}
FOR EACH ROW EXECUTE FUNCTION forbid_audit_mutation();
`;
}
