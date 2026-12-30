import { toast } from "sonner";

/**
 * Every failed request ends here, so people always read what went wrong and what to do next.
 * The server explains its own refusals (see api-server/src/lib/failure.ts); this file covers the
 * cases where no such explanation arrives: no connection, a server that is down, a page fault.
 */
export class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly explained: boolean, readonly code?: string, readonly fields?: Record<string, string>) {
    super(message);
  }
}

function reasonForStatus(status: number): string {
  if (status === 401) return "Your sign-in has ended. Please sign in again.";
  if (status === 403) return "Your role does not allow this.";
  if (status === 413) return "The file or text is too large.";
  if (status === 429) return "There were too many attempts. Wait a few minutes and try again.";
  if (status >= 502 && status <= 504) return "The Gurukul server is not responding right now. Please try again in a few minutes.";
  return "The server had a problem. Please try again in a few minutes.";
}

/** fetch(), with a readable error when the server cannot be reached at all. */
export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, { credentials: "same-origin", ...init });
  } catch {
    throw new RequestError("The Gurukul server could not be reached. Check your internet connection and try again.", 0, false);
  }
}

/** The error to throw for a response that is not ok. */
export async function failureFrom(response: Response): Promise<RequestError> {
  const body = await response.json().catch(() => null) as { error?: unknown; message?: unknown; code?: unknown; fields?: Record<string, string> } | null;
  const text = typeof body?.error === "string" ? body.error : typeof body?.message === "string" ? body.message : "";
  return new RequestError(
    text || reasonForStatus(response.status), response.status, !!text,
    typeof body?.code === "string" ? body.code : undefined, body?.fields,
  );
}

/** `what` is a full sentence saying what failed: "The course could not be saved." */
export function errorMessage(error: unknown, what: string): string {
  if (error instanceof RequestError) return error.explained ? error.message : `${what} ${error.message}`;
  console.error(error);
  return `${what} Something unexpected went wrong on this page. Refresh the page and try again.`;
}

// The login page already explains an ended session, so it needs no second message.
const sessionEnded = (error: unknown) => error instanceof RequestError && error.code === "session-required";
const READING_TIME = 9000;

/** Tells the user why an action failed. */
export function showError(error: unknown, what: string) {
  if (!sessionEnded(error)) toast.error(errorMessage(error, what), { duration: READING_TIME });
}

/** For lists and figures that did not load: one message, however many parts of the page failed. */
export function showLoadError(error: unknown, what: string) {
  if (!sessionEnded(error)) toast.error(errorMessage(error, what), { duration: READING_TIME, id: "load-error" });
}

/** For optional parts of a page: a role that may not see them is not an error. */
export function showOptionalLoadError(error: unknown, what: string) {
  if (!(error instanceof RequestError && error.status === 403)) showLoadError(error, what);
}
