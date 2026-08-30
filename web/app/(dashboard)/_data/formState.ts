/**
 * What a form shows after a submit, and the value it starts at.
 *
 * A separate file from actions.ts, and the reason is a rule rather than a preference: a `'use server'`
 * module may export nothing but async functions. Every export becomes a callable endpoint, so a plain
 * object among them is not merely unused — it makes the whole module fail to load, and the failure
 * appears at the first submit rather than at build or typecheck, because a page that only renders
 * never evaluates the actions module. That is a 500 on the one interaction the screen exists for.
 *
 * So the constant lives here, where it is just data. The type would have been fine either way — types
 * are erased — but it belongs beside the value it describes.
 */

/**
 * `message` is the success case, kept on the page rather than flashed away: "the request has gone to
 * the client" is a fact somebody may want to reread.
 */
export type FormState = { error: string | null; message: string | null };

export const NO_STATE: FormState = { error: null, message: null };
