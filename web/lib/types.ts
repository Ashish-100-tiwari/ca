/**
 * The shapes the backend's /app/* scope returns.
 *
 * Hand-written rather than generated or shared, and that is a considered trade. Importing the
 * backend's Drizzle types would couple a package with a build step to one that deliberately has
 * none, and would drag `pg` into the dashboard's dependency tree for the sake of a few interfaces.
 * The cost is that a column rename in the backend does not break this file's compile — so the
 * contract is pinned by the integration tests over the route, not by the type checker.
 *
 * Every timestamp is a string here. JSON has no date, `JSON.parse` does not revive one, and
 * pretending otherwise with `Date` in the type is how `.toLocaleString is not a function` happens
 * in production and not in development.
 */

export type Role = 'partner' | 'staff';

export type SessionUser = {
  id: string;
  email: string;
  name: string | null;
  role: Role;
  tenantId: string;
  firmName: string | null;
  /**
   * The firm's own timezone, from `tenants.timezone` — the same value the scheduler uses to decide
   * what "today" means. Every date on screen is rendered in it, so this tier needs no timezone
   * setting of its own and cannot show one firm a deadline in another's day.
   */
  timezone: string;
};

export type LoginResponse = {
  cookie: { name: string; value: string; expiresAt: string };
  user: { id: string; email: string; name: string | null; role: Role };
};

/** A row in the queue list. No body — see the backend's QUEUE_COLUMNS for why. */
export type QueueRow = {
  id: string;
  contact: string;
  subject: string | null;
  draftKind: string | null;
  draftStatus: string | null;
  aiModel: string | null;
  promptVersion: string | null;
  draftedAt: string | null;
  createdAt: string;
};

export type QueuePage = { data: QueueRow[]; total: number; limit: number };

export type ThreadMessage = {
  id: string;
  direction: string;
  subject: string | null;
  body: string | null;
  createdAt: string;
  sentAt: string | null;
};

export type ApprovalDetail = QueueRow & {
  body: string | null;
  status: string;
  error: string | null;
  threadId: string | null;
  entityRef: string | null;
  draftInput: unknown;
  /**
   * Resolved from `entityRef`, which may name a lead rather than a client — and a lead that has
   * not given a name yet has none, hence the null. The pages fall back to `contact`.
   */
  client: { name: string | null; email: string | null } | null;
  thread: ThreadMessage[];
};

export type Envelope<T> = { data: T };
export type Decision = { data: { id: string; status: string } };
