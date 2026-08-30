/**
 * There is no home page. The dashboard's front door is the overview, and `requireSession` in the
 * dashboard layout sends anyone without a session to the login form — so this needs no check of
 * its own and must not have one, or the redirect would depend on two things agreeing.
 */
import { redirect } from 'next/navigation';

export default function Index(): never {
  redirect('/overview');
}
