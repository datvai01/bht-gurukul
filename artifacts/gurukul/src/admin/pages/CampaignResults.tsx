import { useCallback, useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { ArrowLeft, Bell, CalendarPlus, ChevronDown, Download, Loader2, RefreshCw, Search, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { adminApi, type CampaignResultsData } from "@/lib/adminApi";
import { showError, showLoadError } from "@/lib/errors";
import { showDate, type SurveyAnswer } from "@/lib/survey";
import { ConfirmDialog } from "../components/campaigns/ConfirmDialog";
import { QuestionResult, TrendCharts } from "../components/campaigns/ResultCharts";
import { StatusBadge, TestModeNote } from "../components/campaigns/StatusBadge";

const number = (value: number) => value.toLocaleString("en-US");
const members = (count: number) => `${number(count)} member${count === 1 ? "" : "s"}`;
const dateTime = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

export default function CampaignResults({ id }: { id: number }) {
  const [, navigate] = useLocation();
  const [data, setData] = useState<CampaignResultsData | null>(null);
  const [dialog, setDialog] = useState<"" | "remind" | "extend" | "close">("");
  const [endDate, setEndDate] = useState("");
  const [exporting, setExporting] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const load = useCallback(() => adminApi.campaigns.results(id).then(result => {
    if (result.campaign.status === "draft" || result.campaign.status === "scheduled") navigate(`/admin/campaigns/${id}/edit`, { replace: true });
    else setData(result);
  }), [id, navigate]);

  useEffect(() => {
    load().catch(err => { showLoadError(err, "The results could not be loaded."); navigate("/admin/campaigns", { replace: true }); });
  }, [load, navigate]);

  // Follow the emails while they are going out.
  useEffect(() => {
    if (!data?.emailsWaiting || data.campaign.status !== "active") return;
    const timer = window.setTimeout(() => { load().catch(() => setData({ ...data })); }, 3000);
    return () => window.clearTimeout(timer);
  }, [data, load]);

  async function exportExcel() {
    setExporting(true);
    try {
      const url = URL.createObjectURL(await adminApi.campaigns.exportFile(id));
      const link = document.createElement("a");
      link.href = url;
      link.download = `${data!.campaign.name.replace(/[^\w -]+/g, "").trim().replace(/\s+/g, "-") || "campaign"}-results.xlsx`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) { showError(err, "The Excel file could not be created."); }
    finally { setExporting(false); }
  }

  async function retry() {
    setRetrying(true);
    try { await adminApi.campaigns.retry(id); await load(); }
    catch (err) { showError(err, "The emails could not be sent again."); }
    finally { setRetrying(false); }
  }

  if (!data) return <div className="flex h-64 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>;
  const { campaign } = data;
  const active = campaign.status === "active";

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 2xl:flex-row 2xl:items-end">
        <div className="min-w-0">
          <Link href="/admin/campaigns" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-secondary"><ArrowLeft className="h-4 w-4" /> All campaigns</Link>
          <h2 className="mt-1 flex flex-wrap items-center gap-3 text-xl font-bold text-secondary"><span className="min-w-0 break-words">{campaign.name}</span> <StatusBadge status={campaign.status} /></h2>
          <p className="text-sm text-muted-foreground">
            {showDate(campaign.startDate)} to {showDate(campaign.endDate)}
            {campaign.closedAt && ` · Closed ${dateTime(campaign.closedAt)}`}
            {campaign.lastReminderAt && ` · Last reminder ${dateTime(campaign.lastReminderAt)}`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {active && data.pending > 0 && <Button onClick={() => setDialog("remind")} className="gap-2 rounded-xl"><Bell className="h-4 w-4" /> Send Reminder</Button>}
          {active && <Button variant="outline" onClick={() => { setEndDate(""); setDialog("extend"); }} className="gap-2 rounded-xl"><CalendarPlus className="h-4 w-4" /> Extend</Button>}
          {active && <Button variant="outline" onClick={() => setDialog("close")} className="gap-2 rounded-xl"><XCircle className="h-4 w-4" /> Close</Button>}
          <Button variant="outline" onClick={exportExcel} disabled={exporting} className="gap-2 rounded-xl">
            {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} Export to Excel
          </Button>
        </div>
      </div>

      {data.testMode && active && <TestModeNote />}
      {active && data.emailsWaiting > 0 && (
        <p className="flex items-center gap-2 text-sm text-blue-800"><Loader2 className="h-4 w-4 animate-spin" /> Sending emails: {number(data.emailsWaiting)} to go. You can leave this page.</p>
      )}
      {active && data.emailsFailed > 0 && data.emailsWaiting === 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          {data.emailsFailed === 1 ? "1 email could not be delivered." : `${number(data.emailsFailed)} emails could not be delivered.`} The reasons are listed under Not Responded.
          <Button size="sm" variant="outline" onClick={retry} disabled={retrying} className="gap-1.5 bg-white"><RefreshCw className="h-3.5 w-3.5" /> Try again</Button>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Figure label="Members invited" value={number(data.invited)} />
        <Figure label="Responses received" value={number(data.responded)} />
        <Figure label="Not responded yet" value={number(data.pending)} />
        <Figure label="Response percentage" value={`${data.responsePercent}%`} />
      </div>

      <Tabs defaultValue="summary" className="min-w-0">
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="summary">Summary</TabsTrigger>
          <TabsTrigger value="responses">Responses ({number(data.responded)})</TabsTrigger>
          <TabsTrigger value="waiting">Not Responded ({number(data.pending)})</TabsTrigger>
        </TabsList>
        <TabsContent value="summary" className="space-y-4">
          {data.responded === 0 && <p className="rounded-2xl border border-border bg-white p-8 text-center text-muted-foreground">No responses yet. The charts appear with the first answer.</p>}
          {data.responded > 0 && (
            <>
              <div className="grid items-start gap-4 lg:grid-cols-2">
                {data.questions.map((question, index) => <QuestionResult key={question.id} number={index + 1} question={question} />)}
              </div>
              <div className="rounded-2xl border border-border bg-white p-5"><TrendCharts trend={data.trend} /></div>
            </>
          )}
        </TabsContent>
        <TabsContent value="responses"><Responses data={data} /></TabsContent>
        <TabsContent value="waiting"><NotResponded data={data} /></TabsContent>
      </Tabs>

      {dialog === "remind" && (
        <ConfirmDialog title="Send a reminder?" action={`Remind ${members(data.pending)}`} failure="The reminder could not be sent."
          description={`${members(data.pending)} who ${data.pending === 1 ? "has" : "have"} not responded will get another email with the same survey link. Members who already answered are not emailed.`}
          onConfirm={async () => { const { count } = await adminApi.campaigns.remind(id); toast.success(`Reminders are going out to ${members(count)}.`); await load(); }} onClose={() => setDialog("")}>
          {data.testMode && <TestModeNote />}
        </ConfirmDialog>
      )}
      {dialog === "extend" && (
        <ConfirmDialog title="Extend this campaign" action="Extend" failure="The end date could not be changed." disabled={!endDate}
          description={`It now ends on ${showDate(campaign.endDate, "long")}. Choose a later end date.`}
          onConfirm={async () => { await adminApi.campaigns.extend(id, endDate); toast.success(`The campaign now ends on ${showDate(endDate)}.`); await load(); }} onClose={() => setDialog("")}>
          <Input type="date" aria-label="New end date" min={campaign.endDate ?? undefined} value={endDate} onChange={event => setEndDate(event.target.value)} className="max-w-52" />
        </ConfirmDialog>
      )}
      {dialog === "close" && (
        <ConfirmDialog title="Close this campaign?" action="Close campaign" failure="The campaign could not be closed."
          description="It will stop taking answers now. The results are kept. A closed campaign cannot be opened again."
          onConfirm={async () => { await adminApi.campaigns.close(id); toast.success("The campaign is closed."); await load(); }} onClose={() => setDialog("")} />
      )}
    </div>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-border bg-white p-4">
      <p className="text-2xl font-bold text-secondary">{value}</p>
      <p className="text-sm text-muted-foreground">{label}</p>
    </div>
  );
}

/** Case-insensitive search on name and email, shared by the two member lists. */
function useSearch<T extends { name: string; email: string }>(rows: T[]) {
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const found = term ? rows.filter(row => `${row.name} ${row.email}`.toLowerCase().includes(term)) : rows;
  const box = (
    <div className="relative max-w-md">
      <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search by name or email" aria-label="Search members" className="bg-white pl-9" />
    </div>
  );
  return { found, box };
}

const answerText = (answer: SurveyAnswer | undefined, type: string) =>
  answer === undefined ? "—" : Array.isArray(answer) ? answer.join(", ") : type === "date" ? showDate(String(answer)) : String(answer);

function Responses({ data }: { data: CampaignResultsData }) {
  const { found, box } = useSearch(data.responses);
  return (
    <div className="space-y-3">
      {box}
      <div className="overflow-hidden rounded-2xl border border-border bg-white">
        {!found.length && <p className="p-8 text-center text-muted-foreground">{data.responded ? "No members found." : "No responses yet."}</p>}
        {found.map(response => (
          <details key={response.id} className="group border-b border-border/50 last:border-0">
            <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 text-sm hover:bg-gray-50">
              <ChevronDown className="h-4 w-4 shrink-0 -rotate-90 text-muted-foreground transition-transform group-open:rotate-0" />
              <span className="min-w-0 flex-1 break-words"><span className="font-medium text-secondary">{response.name}</span> <span className="break-all text-muted-foreground">{response.email}</span></span>
              <span className="shrink-0 text-right text-xs text-muted-foreground">{dateTime(response.respondedAt)}{response.updatedAt.slice(0, 16) > response.respondedAt.slice(0, 16) && <><br />changed {dateTime(response.updatedAt)}</>}</span>
            </summary>
            <dl className="grid gap-x-6 gap-y-3 bg-gray-50 px-4 py-4 text-sm sm:grid-cols-2 sm:pl-11">
              {data.questions.map(question => (
                <div key={question.id} className="min-w-0">
                  <dt className="break-words text-muted-foreground">{question.text}</dt>
                  <dd className="whitespace-pre-line break-words font-medium text-secondary">{answerText(response.answers[question.id], question.type)}</dd>
                </div>
              ))}
            </dl>
          </details>
        ))}
      </div>
    </div>
  );
}

const EMAIL_STATUS = { sent: "Sent", pending: "Waiting to be sent", sending: "Sending", failed: "Not delivered" };

function NotResponded({ data }: { data: CampaignResultsData }) {
  const { found, box } = useSearch(data.notResponded);
  return (
    <div className="space-y-3">
      {box}
      <div className="overflow-hidden rounded-2xl border border-border bg-white">
        <div className="fit-table-wrap">
          <table className="fit-table w-full text-sm">
            <thead className="border-b border-border bg-gray-50">
              <tr>{["Member", "Email", "Last email"].map(heading => <th key={heading} className="px-4 py-3 text-left font-semibold text-muted-foreground">{heading}</th>)}</tr>
            </thead>
            <tbody>
              {!found.length && <tr><td colSpan={3} className="py-10 text-center text-muted-foreground">{data.pending ? "No members found." : "Everyone has responded."}</td></tr>}
              {found.map(member => (
                <tr key={member.id} className="border-b border-border/50">
                  <td data-label="Member" className="px-4 py-2.5 font-medium text-secondary"><span>{member.name}</span></td>
                  <td data-label="Email" className="px-4 py-2.5"><span>{member.email}</span></td>
                  <td data-label="Last email" className="px-4 py-2.5">
                    <div>
                      <span className={member.emailStatus === "failed" ? "text-red-700" : ""}>{EMAIL_STATUS[member.emailStatus]}{member.emailError && `: ${member.emailError}`}</span>
                      {member.link && <a href={member.link} target="_blank" rel="noreferrer" className="ml-3 font-medium text-[#c2410c] underline">Open survey (test only)</a>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
