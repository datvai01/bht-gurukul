/**
 * The message for the first required value that is blank, or null. `labels` reads after "Enter":
 * { title: "a title" }. With `partial` (an edit), values that were not sent stay as they are.
 */
export function missingValue(body: unknown, labels: Record<string, string>, partial = false): string | null {
  const values = (body ?? {}) as Record<string, unknown>;
  for (const [key, label] of Object.entries(labels)) {
    const value = values[key];
    if (partial && value === undefined) continue;
    if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return `Enter ${label}.`;
  }
  return null;
}
