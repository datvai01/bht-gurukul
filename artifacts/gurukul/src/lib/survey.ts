import { apiFetch, failureFrom } from "./errors";

// Shared by the member's survey page and the campaign screens in the admin portal.

export type QuestionType = "yes_no_maybe" | "single" | "multiple" | "text" | "number" | "date";
export type SurveyQuestion = { id: number; text: string; type: QuestionType; options: string[]; required: boolean };
export type SurveyAnswer = string | string[] | number;
export type SurveyAnswers = Record<string, SurveyAnswer>;

export const QUESTION_TYPES: { value: QuestionType; label: string }[] = [
  { value: "yes_no_maybe", label: "Yes / No / Maybe" },
  { value: "single", label: "Single choice" },
  { value: "multiple", label: "Multiple choice" },
  { value: "text", label: "Text response" },
  { value: "number", label: "Number" },
  { value: "date", label: "Date" },
];
export const hasChoices = (type: QuestionType) => type === "single" || type === "multiple";

export function showDate(isoDate: string | null, month: "short" | "long" = "short"): string {
  return isoDate ? new Date(`${isoDate}T00:00:00`).toLocaleDateString("en-US", { month, day: "numeric", year: "numeric" }) : "";
}

export type Survey = {
  name: string; description: string; endDate: string; memberName: string;
  responded: boolean; answers: SurveyAnswers; questions: SurveyQuestion[];
};

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await apiFetch(`/api/surveys${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw await failureFrom(res);
  return res.json();
}

export const openSurvey = (id: string) => post<Survey>("/open", { id });
export const answerSurvey = (id: string, answers: SurveyAnswers) => post<{ updated: boolean }>("/answer", { id, answers });
