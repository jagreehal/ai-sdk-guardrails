/** Part of the original text to replace with `<label>`. */
export interface Span {
  start: number;
  end: number;
  label: string;
}

const lengthOf = ({ start, end }: Span): number => end - start;

/** Masks the spans. Overlapping ones become one, named after the longest. */
export function maskSpans(text: string, spans: Array<Span>): string {
  const merged: Array<Span> = [];

  for (const span of spans.toSorted((a, b) => a.start - b.start)) {
    const last = merged.at(-1);

    if (last === undefined || span.start >= last.end) {
      merged.push({ ...span });
    } else {
      last.label = lengthOf(span) > lengthOf(last) ? span.label : last.label;
      last.end = Math.max(last.end, span.end);
    }
  }

  let masked = '';
  let position = 0;

  for (const { start, end, label } of merged) {
    masked += `${text.slice(position, start)}<${label}>`;
    position = end;
  }

  return masked + text.slice(position);
}
