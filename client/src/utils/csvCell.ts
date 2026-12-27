/** Escape one CSV cell and neutralize spreadsheet formula injection. */
export function csvCell(v: unknown): string {
  let t = v == null ? '' : String(v);
  // Prefix cells that spreadsheets treat as formulas, including tab/CR leaders.
  if (/^[=+\-@\t\r]/.test(t)) {
    t = "'" + t;
  }
  return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}
