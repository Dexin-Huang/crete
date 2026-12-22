// The first sentence of a comment written above a function: what the function does, in its author's words.
export function firstSentence(lines) {
  const text = [];
  for (const line of lines.map(line => line.trim())) {
    if (line.startsWith('@') || (!line && text.length)) break;
    if (line) text.push(line);
  }
  return text.join(' ').match(/^.*?[.!?](?=\s|$)/)?.[0] ?? (text.join(' ') || undefined);
}

// A signature on one line, however its author wrapped it.
export const oneLine = text => text.replace(/\s+/g, ' ').replace(/([(<[]) /g, '$1').replace(/,? ([)>\]])/g, '$1').trim();
