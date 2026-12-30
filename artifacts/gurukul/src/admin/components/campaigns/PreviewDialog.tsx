import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SurveyQuestions } from "@/components/survey/SurveyQuestions";
import { adminApi, type CampaignInput } from "@/lib/adminApi";
import { errorMessage } from "@/lib/errors";
import type { SurveyAnswers, SurveyQuestion } from "@/lib/survey";

type Props = { campaign: CampaignInput; questions: SurveyQuestion[]; onClose: () => void };

/** The survey and the email exactly as a member sees them. Nothing is saved or sent. */
export function PreviewDialog({ campaign, questions, onClose }: Props) {
  const [answers, setAnswers] = useState<SurveyAnswers>({});
  const [email, setEmail] = useState<{ subject: string; html: string } | null>(null);
  const [emailError, setEmailError] = useState("");

  useEffect(() => {
    adminApi.campaigns.previewEmail(campaign).then(setEmail).catch(err => setEmailError(errorMessage(err, "The email preview could not be shown.")));
    // The preview shows the campaign as it was when it was opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[92vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Preview</DialogTitle>
          <DialogDescription>This is what members will see. Answers entered here are not saved.</DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="survey" className="min-w-0">
          <TabsList><TabsTrigger value="survey">Survey</TabsTrigger><TabsTrigger value="email">Email</TabsTrigger></TabsList>
          <TabsContent value="survey" className="space-y-4 rounded-xl bg-background p-4">
            <h3 className="break-words text-xl font-bold text-secondary">{campaign.name || "Campaign name"}</h3>
            {campaign.description && <p className="whitespace-pre-line break-words">{campaign.description}</p>}
            {questions.length
              ? <SurveyQuestions questions={questions.map(question => ({ ...question, options: question.options.filter(option => option.trim()) }))} answers={answers} onChange={setAnswers} />
              : <p className="text-muted-foreground">No questions yet.</p>}
          </TabsContent>
          <TabsContent value="email" className="space-y-2">
            {emailError && <p role="alert" className="text-sm text-red-700">{emailError}</p>}
            {email && (
              <>
                <p className="text-sm"><span className="font-semibold">Subject:</span> {email.subject}</p>
                <iframe title="Email preview" sandbox="" srcDoc={email.html} className="h-[28rem] w-full rounded-xl border border-border bg-white" />
              </>
            )}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
