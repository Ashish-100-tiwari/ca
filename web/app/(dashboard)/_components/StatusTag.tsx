/**
 * A status, as a word and a colour — in that order of importance.
 *
 * The word is always rendered. Colour carries the same information a second time for whoever can
 * see it, and no information that the text does not: a screen where "overdue" is only red is a
 * screen that says nothing to a reader with a monochrome display or a common form of colour
 * blindness. The one thing the colour adds is skimmability down a column of forty rows.
 */
import { statusOf } from '@/lib/format';

export default function StatusTag({ status }: { status: string }) {
  const { label, tone } = statusOf(status);
  return <span className={`tag tone-${tone}`}>{label}</span>;
}
