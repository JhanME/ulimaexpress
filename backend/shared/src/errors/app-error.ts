export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends AppError {
  constructor(message = 'Revisa los datos enviados.', details?: Record<string, unknown>) {
    super(400, 'VALIDATION_ERROR', message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Debes iniciar sesion nuevamente.', code = 'UNAUTHORIZED') {
    super(401, code, message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'No tienes permiso para realizar esta accion.', code = 'FORBIDDEN') {
    super(403, code, message);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'No se encontro el recurso solicitado.', code = 'NOT_FOUND') {
    super(404, code, message);
  }
}

export class ConflictError extends AppError {
  constructor(
    message = 'La operacion no puede completarse en el estado actual.',
    code = 'CONFLICT',
  ) {
    super(409, code, message);
  }
}

export class RateLimitError extends AppError {
  /** Segundos que el cliente debe esperar; el middleware de errores lo envía como Retry-After. */
  public readonly retryAfterSeconds?: number;

  constructor(
    message = 'Espera antes de intentar nuevamente.',
    code = 'OTP_ATTEMPTS_EXCEEDED',
    retryAfterSeconds?: number,
  ) {
    super(429, code, message, retryAfterSeconds !== undefined ? { retryAfterSeconds } : undefined);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Dependencia externa no disponible (p. ej. el servidor SMTP). Sin detalles internos. */
export class ServiceUnavailableError extends AppError {
  constructor(message = 'Servicio no disponible temporalmente.', code = 'SERVICE_UNAVAILABLE') {
    super(503, code, message);
  }
}
