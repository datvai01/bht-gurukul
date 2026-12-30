import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { ArrowLeft, Eye, Loader2, Rocket, Save } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { adminApi, type CampaignInput, type CampaignMember, type CampaignStatus } from "@/lib/adminApi";
import { showError, showLoadError } from "@/lib/errors";
import { hasChoices, type SurveyQuestion } from "@/lib/survey";
import { templeToday } from "@/lib/temple-date";
import { RichTextEditor } from "../components/email/RichTextEditor";
import { LaunchDialog } from "../components/campaigns/LaunchDialog";
import { MemberPicker } from "../components/campaigns/MemberPicker";
import { PreviewDialog } from "../components/campaigns/PreviewDialog";
import { newQuestion, QuestionBuilder } from "../components/campaigns/QuestionBuilder";
import { StatusBadge } from "../components/campaigns/StatusBadge";

// Create a campaign, or change one that has not been launched yet (id null = new).

type Form = Omit<CampaignInput, "memberIds" | "questions">;
const EMPTY: Form = { name: "", description: "", startDate: "", endDate: "", emailSubject: "", emailHtml: "", audience: "all" };

export default function CampaignEditor({ id }: { id: number | null }) {
  const [, navigate] = useLocation();
  const [form, setForm] = useState<Form>(EMPTY);
  const [questions, setQuestions] = useState<SurveyQuestion[]>(() => id ? [] : [newQuestion()]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [members, setMembers] = useState<CampaignMember[] | null>(null);
  const [status, setStatus] = useState<CampaignStatus>("draft");
  const [loading, setLoading] = useState(id !== null);
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [dirty, setDirty] = useState(false);
  // A new campaign gets its id with the first save; later saves change that same draft.
  const savedId = useRef(id);

  useEffect(() => {
    adminApi.campaigns.members().then(setMembers).catch(err => showLoadError(err, "The members could not be loaded."));
    if (id === null) return;
    adminApi.campaigns.get(id).then(campaign => {
      if (campaign.status === "active" || campaign.status === "completed") {
        navigate(`/admin/campaigns/${id}/results`, { replace: true });
        return;
      }
      const { name, description, emailSubject, emailHtml, audience } = campaign;
      setForm({ name, description, emailSubject, emailHtml, audience, startDate: campaign.startDate ?? "", endDate: campaign.endDate ?? "" });
      setQuestions(campaign.questions);
      setSelected(new Set(campaign.memberIds));
      setStatus(campaign.status);
      setLoading(false);
    }).catch(err => { showLoadError(err, "The campaign could not be loaded."); navigate("/admin/campaigns", { replace: true }); });
  }, [id, navigate]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const set = (part: Partial<Form>) => { setForm(previous => ({ ...previous, ...part })); setDirty(true); };
  const input = (): CampaignInput => {
    const known = members && new Set(members.map(member => member.id));
    return {
      ...form,
      memberIds: [...selected].filter(member => !known || known.has(member)), // leaves out members deleted since
      questions: questions.map(({ text, type, options, required }) => ({ text, type, required, options: hasChoices(type) ? options : [] })),
    };
  };

  async function save(): Promise<boolean> {
    setSaving(true);
    try {
      if (savedId.current) await adminApi.campaigns.update(savedId.current, input());
      else savedId.current = (await adminApi.campaigns.create(input())).id;
      setDirty(false);
      return true;
    } catch (err) {
      showError(err, "The campaign could not be saved.");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function saveAndLeave() {
    if (!await save()) return;
    toast.success(status === "scheduled" ? "The changes are saved. The campaign is still scheduled." : "The draft is saved.");
    navigate("/admin/campaigns");
  }

  async function backToDraft() {
    try {
      await adminApi.campaigns.unschedule(savedId.current!);
      setStatus("draft");
      toast.success("The campaign is a draft again and will not be sent.");
    } catch (err) { showError(err, "The campaign could not be changed back to a draft."); }
  }

  if (loading) return <div className="flex h-64 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>;

  const today = templeToday();
  const invitable = members?.filter(member => member.email).length;
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <Link href="/admin/campaigns" onClick={event => { if (dirty && !window.confirm("Leave without saving your changes?")) event.preventDefault(); }}
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-secondary"><ArrowLeft className="h-4 w-4" /> All campaigns</Link>
        <h2 className="mt-1 flex flex-wrap items-center gap-3 text-xl font-bold text-secondary">{id ? "Edit Campaign" : "Create Campaign"} <StatusBadge status={status} /></h2>
      </div>

      <Section title="1. Campaign">
        <Field label="Campaign name" id="campaign-name" required>
          <Input id="campaign-name" value={form.name} maxLength={150} placeholder="e.g. Summer Camp 2027 – Interest Survey" onChange={event => set({ name: event.target.value })} />
        </Field>
        <Field label="Description" id="campaign-description" hint="Shown at the top of the survey.">
          <Textarea id="campaign-description" value={form.description} maxLength={2000} rows={3} onChange={event => set({ description: event.target.value })} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Start date" id="campaign-start">
            <Input id="campaign-start" type="date" min={today} value={form.startDate} onChange={event => set({ startDate: event.target.value })} />
          </Field>
          <Field label="End date" id="campaign-end" hint="The survey closes by itself at the end of this day.">
            <Input id="campaign-end" type="date" min={form.startDate || today} value={form.endDate} onChange={event => set({ endDate: event.target.value })} />
          </Field>
        </div>
      </Section>

      <Section title="2. Questions">
        <QuestionBuilder questions={questions} onChange={next => { setQuestions(next); setDirty(true); }} />
      </Section>

      <Section title="3. Email" hint="The greeting with the member's name and the button that opens their survey are added for you.">
        <Field label="Email subject" id="campaign-subject">
          <Input id="campaign-subject" value={form.emailSubject} maxLength={200} onChange={event => set({ emailSubject: event.target.value })} />
        </Field>
        <Field label="Email message" id="campaign-message">
          <RichTextEditor id="campaign-message" value={form.emailHtml} onChange={emailHtml => { if (emailHtml !== form.emailHtml) set({ emailHtml }); }} placeholder="Tell members what you are planning and why you are asking." />
        </Field>
      </Section>

      <Section title="4. Who receives it">
        <div role="radiogroup" aria-label="Who receives it" className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <label className="flex items-center gap-2">
            <input type="radio" name="audience" checked={form.audience === "all"} onChange={() => set({ audience: "all" })} className="accent-[#c2410c]" />
            All members{invitable === undefined ? "" : ` (${invitable.toLocaleString("en-US")} with an email address)`}
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="audience" checked={form.audience === "selected"} onChange={() => set({ audience: "selected" })} className="accent-[#c2410c]" />
            Selected members
          </label>
        </div>
        {form.audience === "selected" && <MemberPicker members={members} selected={selected} onChange={next => { setSelected(next); setDirty(true); }} />}
      </Section>

      <div className="flex flex-wrap justify-end gap-2 pb-20">
        {status === "scheduled" && <Button variant="outline" onClick={backToDraft} disabled={saving} className="rounded-xl">Back to draft</Button>}
        <Button variant="outline" onClick={() => setPreviewing(true)} className="gap-2 rounded-xl"><Eye className="h-4 w-4" /> Preview</Button>
        <Button variant="outline" onClick={saveAndLeave} disabled={saving} className="gap-2 rounded-xl">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} {status === "scheduled" ? "Save changes" : "Save draft"}
        </Button>
        <Button onClick={async () => { if (await save()) setLaunching(true); }} disabled={saving} className="gap-2 rounded-xl"><Rocket className="h-4 w-4" /> Launch…</Button>
      </div>

      {previewing && <PreviewDialog campaign={input()} questions={questions} onClose={() => setPreviewing(false)} />}
      {launching && savedId.current && (
        <LaunchDialog campaign={{ id: savedId.current, name: form.name, status }} onClose={() => setLaunching(false)} onDone={() => navigate("/admin/campaigns")} />
      )}
    </div>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="space-y-4 rounded-2xl border border-border bg-white p-4 sm:p-6">
      <div>
        <h3 className="font-bold text-secondary">{title}</h3>
        {hint && <p className="text-sm text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

function Field({ label, id, required, hint, children }: { label: string; id: string; required?: boolean; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium text-secondary">{label}{required && <span className="text-red-600"> *</span>}</label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}
