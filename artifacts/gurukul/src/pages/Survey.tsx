import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SurveyQuestions } from "@/components/survey/SurveyQuestions";
import { errorMessage, RequestError } from "@/lib/errors";
import { answerSurvey, openSurvey, showDate, type Survey as SurveyData, type SurveyAnswers } from "@/lib/survey";

// Opened from the personal link in a campaign email (/survey?id=…). No sign-in is needed.

export default function Survey() {
  const id = new URLSearchParams(window.location.search).get("id") ?? "";
  const [survey, setSurvey] = useState<SurveyData | null>(null);
  const [answers, setAnswers] = useState<SurveyAnswers>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");      // the survey cannot be shown
  const [failure, setFailure] = useState("");      // the answers were not saved
  const [saving, setSaving] = useState(false);
  const [thanks, setThanks] = useState<"" | "saved" | "updated">("");

  useEffect(() => {
    openSurvey(id).then(data => {
      setSurvey(data);
      setAnswers(data.answers);
      document.title = `${data.name} | BHT Gurukul`;
    }).catch(err => setProblem(errorMessage(err, "The survey could not be opened.")));
  }, [id]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setFailure("");
    setErrors({});
    try {
      const { updated } = await answerSurvey(id, answers);
      setThanks(updated ? "updated" : "saved");
      window.scrollTo(0, 0);
    } catch (err) {
      const fields = err instanceof RequestError ? err.fields ?? {} : {};
      setErrors(fields);
      setFailure(errorMessage(err, "Your answers could not be saved."));
      const first = survey?.questions.find(question => fields[question.id]);
      if (first) document.getElementById(`question-${first.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    } finally {
      setSaving(false);
    }
  }

  if (problem) return <Page><Card><h1 className="text-xl font-bold text-secondary">Survey not available</h1><p role="alert">{problem}</p></Card></Page>;
  if (!survey) return <Page><div className="flex justify-center py-20"><Loader2 className="h-7 w-7 animate-spin text-primary" aria-label="Loading" /></div></Page>;

  if (thanks) {
    return (
      <Page>
        <Card>
          <CheckCircle2 className="mx-auto h-12 w-12 text-green-700" />
          <h1 className="text-2xl font-bold text-secondary">{thanks === "saved" ? "Thank you!" : "Your answers were updated"}</h1>
          <p>We have saved your answers to “{survey.name}”.</p>
          <p className="text-sm text-muted-foreground">You can change them until {showDate(survey.endDate, "long")} with the same link.</p>
          <Button variant="outline" onClick={() => setThanks("")} className="rounded-xl">Change my answers</Button>
        </Card>
      </Page>
    );
  }

  return (
    <Page>
      <div className="mb-6 space-y-2">
        <h1 className="break-words text-2xl font-bold text-secondary sm:text-3xl">{survey.name}</h1>
        <p>Namaste {survey.memberName},</p>
        {survey.description && <p className="whitespace-pre-line break-words">{survey.description}</p>}
        <p className="text-sm text-muted-foreground">
          {survey.responded ? "You have already answered. You can change your answers below" : "Please answer"} until {showDate(survey.endDate, "long")}. Questions marked <span className="text-red-600">*</span> are required.
        </p>
      </div>
      <form onSubmit={submit} noValidate>
        <SurveyQuestions questions={survey.questions} answers={answers} onChange={setAnswers} errors={errors} />
        {failure && <p role="alert" className="mt-5 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800">{failure}</p>}
        <Button type="submit" disabled={saving} className="mt-6 h-12 w-full gap-2 rounded-xl text-base sm:w-auto sm:px-10">
          {saving && <Loader2 className="h-4 w-4 animate-spin" />} {survey.responded ? "Update my answers" : "Submit"}
        </Button>
      </form>
    </Page>
  );
}

function Page({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-background">
      <header className="bg-secondary px-4 py-4 text-center text-white">
        <p className="font-bold">Bhartiya Hindu Temple Gurukul</p>
      </header>
      <main className="mx-auto max-w-2xl px-4 py-8">{children}</main>
    </div>
  );
}

function Card({ children }: { children: ReactNode }) {
  return <div className="space-y-3 rounded-2xl border border-border bg-white p-6 text-center sm:p-10">{children}</div>;
}
