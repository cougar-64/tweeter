// AI-assisted: see AI-ATTRIBUTION.md
/** Keep API status labels and JavaScript error prefixes out of user messages. */
export function errorMessage(error: unknown, fallback = "Something went wrong. Please try again."): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const cleaned = message.trim().replace(
    /^(?:Error:\s*|\[(?:Bad Request|Unauthorized|Forbidden|Not Found|Conflict|Internal Server Error)\]\s*)+/i,
    "",
  ).trim();
  return cleaned || fallback;
}
