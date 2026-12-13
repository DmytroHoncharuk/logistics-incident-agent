import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { DomainError } from '../common/domain-error';

export interface ToolErrorResult {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export async function runToolSafely<T>(operation: () => Promise<T>) {
  try {
    return { ok: true as const, data: await operation() };
  } catch (error) {
    return toToolErrorResult(error);
  }
}

export function toToolErrorResult(error: unknown): ToolErrorResult {
  if (error instanceof DomainError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    };
  }
  if (error instanceof ZodError) {
    return {
      ok: false,
      error: {
        code: 'INVALID_TOOL_ARGUMENTS',
        message: 'Tool arguments failed validation.',
        details: { issues: error.issues },
      },
    };
  }
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    ['P2024', 'P2034'].includes(error.code)
  ) {
    return {
      ok: false,
      error: {
        code: 'TRANSIENT_TOOL_ERROR',
        message:
          'The database operation could not complete. It can be retried.',
      },
    };
  }
  return {
    ok: false,
    error: {
      code: 'INTERNAL_TOOL_ERROR',
      message: 'The tool could not complete the operation.',
    },
  };
}
