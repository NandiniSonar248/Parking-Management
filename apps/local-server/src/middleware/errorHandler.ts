import type { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';

export function paramStr(req: Request, key: string): string {
  const raw = req.params[key];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) {
    throw new AppError(400, 'MISSING_PARAM', `Missing route parameter: ${key}`);
  }
  return val;
}

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: err.code,
      message: err.message,
      details: err.details,
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Input validation failed.',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }

  console.error('Unhandled server error:', err);
  res.status(500).json({
    error: 'INTERNAL_SERVER_ERROR',
    message: 'An unexpected internal error occurred.',
  });
}
