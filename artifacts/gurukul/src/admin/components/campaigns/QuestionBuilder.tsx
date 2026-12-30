import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { hasChoices, QUESTION_TYPES, type QuestionType, type SurveyQuestion } from "@/lib/survey";

// `id` only identifies a question on this page; the server gives saved questions their own.

let nextId = -1;
export const newQuestion = (): SurveyQuestion => ({ id: nextId--, text: "", type: "yes_no_maybe", options: [], required: true });

type Props = { questions: SurveyQuestion[]; onChange: (questions: SurveyQuestion[]) => void };

export function QuestionBuilder({ questions, onChange }: Props) {
  const change = (index: number, part: Partial<SurveyQuestion>) =>
    onChange(questions.map((question, i) => i === index ? { ...question, ...part } : question));

  function move(index: number, by: 1 | -1) {
    const next = [...questions];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    onChange(next);
  }

  return (
    <div className="space-y-4">
      {questions.map((question, index) => (
        <div key={question.id} className="space-y-3 rounded-xl border border-border bg-gray-50 p-4" data-testid="question">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-semibold text-secondary">Question {index + 1}</p>
            <div className="flex gap-1">
              <IconButton icon={ArrowUp} label={`Move question ${index + 1} up`} disabled={index === 0} onClick={() => move(index, -1)} />
              <IconButton icon={ArrowDown} label={`Move question ${index + 1} down`} disabled={index === questions.length - 1} onClick={() => move(index, 1)} />
              <IconButton icon={Trash2} label={`Delete question ${index + 1}`} onClick={() => onChange(questions.filter((_, i) => i !== index))} />
            </div>
          </div>
          <Input value={question.text} maxLength={300} aria-label={`Question ${index + 1}`} placeholder="Type your question"
            onChange={event => change(index, { text: event.target.value })} className="bg-white" />
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
            <select value={question.type} aria-label={`Answer type for question ${index + 1}`} className="h-10 rounded-xl border border-input bg-white px-3 text-sm"
              onChange={event => {
                const type = event.target.value as QuestionType;
                change(index, { type, options: hasChoices(type) && !question.options.length ? ["", ""] : question.options });
              }}>
              {QUESTION_TYPES.map(type => <option key={type.value} value={type.value}>{type.label}</option>)}
            </select>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={question.required} onChange={event => change(index, { required: event.target.checked })} className="h-4 w-4 accent-[#c2410c]" />
              Must be answered
            </label>
          </div>
          {hasChoices(question.type) && (
            <Choices number={index + 1} options={question.options} onChange={options => change(index, { options })} />
          )}
        </div>
      ))}
      <Button type="button" variant="outline" onClick={() => onChange([...questions, newQuestion()])} className="gap-2 rounded-xl">
        <Plus className="h-4 w-4" /> Add Question
      </Button>
    </div>
  );
}

function Choices({ number, options, onChange }: { number: number; options: string[]; onChange: (options: string[]) => void }) {
  return (
    <div className="space-y-2">
      {options.map((option, index) => (
        <div key={index} className="flex max-w-md items-center gap-1">
          <Input value={option} maxLength={150} placeholder={`Choice ${index + 1}`} aria-label={`Question ${number}, choice ${index + 1}`} className="h-9 bg-white"
            onChange={event => onChange(options.map((item, i) => i === index ? event.target.value : item))} />
          <IconButton icon={X} label={`Remove choice ${index + 1}`} disabled={options.length <= 2} onClick={() => onChange(options.filter((_, i) => i !== index))} />
        </div>
      ))}
      <button type="button" onClick={() => onChange([...options, ""])} disabled={options.length >= 20} className="text-sm font-medium text-[#c2410c] hover:underline disabled:opacity-50">
        + Add choice
      </button>
    </div>
  );
}

function IconButton({ icon: Icon, label, onClick, disabled }: { icon: React.ElementType; label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} disabled={disabled}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-white hover:text-secondary disabled:opacity-30">
      <Icon className="h-4 w-4" />
    </button>
  );
}
