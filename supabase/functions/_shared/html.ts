// HTML copy of a plain-text email: exactly the same words, laid out the way Gmail lays out a typed
// email (a <div> per line), so the closing "<name>\nTeam Your Company" can sit in Gmail's own
// signature block. No images, no styling, no tracking; links point straight at the same plain URL.

const SIGNATURE_LAST_LINE = "Team Your Company";

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function htmlLine(line: string): string {
  if (!line.trim()) return "<div><br></div>";
  const linked = escapeHtml(line).replace(/https?:\/\/[^\s<]*[^\s<.,;:!?)]/g, (u) => `<a href="${u}">${u}</a>`);
  return `<div>${linked}</div>`;
}

export function toHtml(body: string): string {
  const lines = body.replace(/\r/g, "").replace(/\s+$/, "").split("\n");
  // The signature is the line before "Team Your Company" (the [Name]) through the end.
  let sigStart = lines.length;
  if (lines[lines.length - 1]?.trim() === SIGNATURE_LAST_LINE) {
    let j = lines.length - 2;
    while (j >= 0 && !lines[j].trim()) j--;
    sigStart = Math.max(j, 0);
  }
  const main = lines.slice(0, sigStart);
  while (main.length && !main[main.length - 1].trim()) main.pop();
  const sig = lines.slice(sigStart).filter((l) => l.trim());

  let html = main.map(htmlLine).join("\n");
  if (sig.length) {
    // Gmail's signature markup, without the "--" line Gmail can put above it (no dashes in our copy).
    html += `${html ? "\n<div><br></div>\n" : ""}<div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">` +
      `<div dir="ltr">${sig.map(escapeHtml).join("<br>")}</div></div>`;
  }
  return `<div dir="ltr">\n${html}\n</div>`;
}
