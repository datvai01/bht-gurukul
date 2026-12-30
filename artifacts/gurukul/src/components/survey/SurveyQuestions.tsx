import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { SurveyAnswer, SurveyAnswers, SurveyQuestion } from "@/lib/survey";

// The questions as a member sees them, on the survey page and in the administrator's preview.

type Props = {
  questions: SurveyQuestion[];
  answers: SurveyAnswers;
  onChange: (answers: SurveyAnswers) => void;
  errors?: Record<string, string>;
};

export function SurveyQuestions({ questions, answers, onChange, errors = {} }: Props) {
  function set(id: number, answer: SurveyAnswer | undefined) {
    const { [id]: _previous, ...rest } = answers;
    onChange(answer === undefined ? rest : { ...rest, [id]: answer });
  }
  return (
    <div className="space-y-5">
      {questions.map((question, index) => (
        <Question key={question.id} number={index + 1} question={question} answer={answers[question.id]}
          error={errors[question.id]} onChange={answer => set(question.id, answer)} />
      ))}
    </div>
  );
}

function Question({ number, question, answer, error, onChange }: {
  number: number; question: SurveyQuestion; answer: SurveyAnswer | undefined; error?: string;
  onChange: (answer: SurveyAnswer | undefined) => void;
}) {
  const id = `question-${question.id}`;
  const errorId = error ? `${id}-error` : undefined;
  const typed = {
    "aria-labelledby": `${id}-label`, "aria-invalid": !!error, "aria-describedby": errorId, "aria-required": question.required,
    className: "text-base bg-white",
  };
  const value = answer === undefined || Array.isArray(answer) ? "" : String(answer);

  return (
    <div id={id} role="group" aria-labelledby={`${id}-label`}
      className={`rounded-2xl border bg-white p-4 sm:p-5 ${error ? "border-red-400" : "border-border"}`}>
      <p id={`${id}-label`} className="mb-3 font-semibold text-secondary">
        {number}. {question.text}
        {question.required ? <span className="text-red-600" title="Required"> *</span> : <span className="text-sm font-normal text-muted-foreground"> (optional)</span>}
      </p>

      {question.type === "text" && <Textarea {...typed} rows={3} maxLength={2000} value={value} onChange={event => onChange(event.target.value || undefined)} />}
      {question.type === "number" && (
        <Input {...typed} className="max-w-40 bg-white text-base" inputMode="decimal" maxLength={12} value={value}
          onChange={event => onChange(event.target.value || undefined)} />
      )}
      {question.type === "date" && (
        <Input {...typed} className="max-w-52 bg-white text-base" type="date" value={value} onChange={event => onChange(event.target.value || undefined)} />
      )}
      {(question.type === "yes_no_maybe" || question.type === "single" || question.type === "multiple") && (
        <Choices question={question} id={id} errorId={errorId} answer={answer} onChange={onChange} />
      )}

      {error && <p id={errorId} className="mt-2 text-sm text-red-700" role="alert">{error}</p>}
    </div>
  );
}

function Choices({ question, id, errorId, answer, onChange }: {
  question: SurveyQuestion; id: string; errorId?: string; answer: SurveyAnswer | undefined;
  onChange: (answer: SurveyAnswer | undefined) => void;
}) {
  const multiple = question.type === "multiple";
  const options = question.type === "yes_no_maybe" ? ["Yes", "No", "Maybe"] : question.options;
  const chosen = Array.isArray(answer) ? answer : answer === undefined ? [] : [String(answer)];

  function choose(option: string, checked: boolean) {
    if (!multiple) return onChange(option);
    const next = checked ? [...chosen, option] : chosen.filter(item => item !== option);
    onChange(next.length ? next : undefined);
  }

  return (
    <>
      {multiple && <p className="-mt-2 mb-3 text-sm text-muted-foreground">Choose all that apply.</p>}
      <div className={question.type === "yes_no_maybe" ? "flex flex-wrap gap-2 [&>label]:flex-auto" : "grid gap-2 sm:grid-cols-2"}>
        {options.map((option, index) => (
          <label key={index} className={`flex min-h-12 cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 transition-colors focus-within:ring-2 focus-within:ring-primary ${
            chosen.includes(option) ? "border-primary bg-primary/10 font-semibold" : "border-border hover:border-primary/60"}`}>
            <input type={multiple ? "checkbox" : "radio"} name={id} checked={chosen.includes(option)} aria-describedby={errorId}
              onChange={event => choose(option, event.target.checked)} className="h-4 w-4 shrink-0 accent-[#c2410c]" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{option}</span>
          </label>
        ))}
      </div>
      {!multiple && !question.required && chosen.length > 0 && (
        <button type="button" onClick={() => onChange(undefined)} className="mt-2 text-sm text-muted-foreground underline">Clear my answer</button>
      )}
    </>
  );
}
