/**
 * Maps Postgres error codes onto HTTP responses.
 *
 * The point is that the constraints in 0001_init.sql are the real validation layer, and
 * a violation should read as a clear 4xx rather than a 500. In particular:
 *
 *   23505 on job_runs is not an error at all in spirit — it means "this reminder was
 *          already sent today", which is exactly what the constraint is for.
 *   23503 on a composite (tenant_id, client_id) key means the client belongs to another
 *          tenant or does not exist. The database caught what the code did not.
 *   42501 is a row-level security refusal: a handler tried to write a row for a tenant
 *          other than the one in the transaction.
 */
export type PgError = { code?: string; constraint?: string; detail?: string; message: string };

const isPgError = (e: unknown): e is PgError =>
  typeof e === 'object' && e !== null && 'code' in e && typeof (e as PgError).code === 'string';

/**
 * Drizzle does not rethrow the driver's error: it wraps it in a DrizzleQueryError whose
 * message is `Failed query: ...` and whose `cause` is the pg error carrying the SQLSTATE.
 * So the code is one or two levels down, and inspecting only the top-level error turns
 * every constraint violation into a 500 — which is what happened until an integration
 * test against a real database asserted on the code and got `undefined`.
 *
 * The chain is walked with a depth bound rather than followed to the end, because a
 * `cause` cycle would otherwise hang the error handler.
 *
 * Exported because a handful of callers need the SQLSTATE itself rather than the HTTP mapping
 * below: the same code means different things in different directions. A 23503 on an insert is
 * "you named a row that does not exist"; on a delete it is "rows still point at this one", which is
 * a 409 about the rows that *do* exist. See the DELETE handlers in routes/appTables.ts.
 */
export function findPgError(err: unknown, depth = 4): PgError | null {
  let current = err;
  for (let i = 0; i < depth && current; i += 1) {
    if (isPgError(current)) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export type MappedError = { status: number; body: { error: string; constraint?: string } };

export function mapPgError(raw: unknown): MappedError | null {
  const err = findPgError(raw);
  if (!err) return null;
  const constraint = err.constraint;
  switch (err.code) {
    case '23505': // unique_violation
      return {
        status: 409,
        body: { error: 'conflicts with an existing row', ...(constraint ? { constraint } : {}) },
      };
    case '23503': // foreign_key_violation
      return {
        status: 422,
        body: {
          error: 'references a row that does not exist in this tenant',
          ...(constraint ? { constraint } : {}),
        },
      };
    case '23514': // check_violation
      return {
        status: 422,
        body: { error: 'violates a column constraint', ...(constraint ? { constraint } : {}) },
      };
    case '23502': // not_null_violation
      return { status: 422, body: { error: 'a required field is missing' } };
    case '22P02': // invalid_text_representation, e.g. a bad uuid or date
      return { status: 400, body: { error: 'malformed value for a typed column' } };
    case '42501': // insufficient_privilege — includes RLS WITH CHECK refusals
      return { status: 403, body: { error: 'not permitted for this tenant' } };
    case '40001': // serialization_failure
    case '40P01': // deadlock_detected
      return { status: 503, body: { error: 'write conflict, retry' } };
    case '53300': // too_many_connections
      return { status: 503, body: { error: 'database unavailable' } };
    default:
      return null;
  }
}
