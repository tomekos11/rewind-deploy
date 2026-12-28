/** Accepts comments and trailing commas, as people write them in VS Code. */
export function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n' }
    else if (c === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 1 }
    else if (c === '}' || c === ']') { const kept = out.trimEnd(); out = (kept.endsWith(',') ? kept.slice(0, -1) : out) + c }
    else out += c;
  }
  return JSON.parse(out.replace(/^\uFEFF/, ''));
}
