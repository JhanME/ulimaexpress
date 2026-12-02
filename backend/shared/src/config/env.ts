import { z } from 'zod';

/**
 * Valida variables de entorno con Zod sin exponer secretos en mensajes de error.
 */
export function parseEnv<T extends z.ZodTypeAny>(
  schema: T,
  env: Record<string, string | undefined> = process.env,
): z.infer<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    const fields = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Configuración de entorno inválida: ${fields.join('; ')}`);
  }
  return result.data;
}
