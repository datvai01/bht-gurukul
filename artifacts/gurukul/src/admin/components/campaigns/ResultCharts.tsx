import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { CampaignQuestionResult, CampaignResultsData } from "@/lib/adminApi";
import { showDate } from "@/lib/survey";

// Every chart shows one measure, so one color is enough and no legend is needed.
const COLOR = "#c2410c";

const axis = { tickLine: false, axisLine: false, tick: { fontSize: 12, fill: "#57534e" } } as const;
const shortDay = (date: string) => new Date(`${date}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });

export function TrendCharts({ trend }: { trend: CampaignResultsData["trend"] }) {
  const common = { data: trend, margin: { top: 8, right: 12, left: -16, bottom: 0 } };
  // An array, because Recharts does not look for its parts inside a fragment.
  const parts = (label: string) => [
    <CartesianGrid key="grid" stroke="#eeeae5" vertical={false} />,
    <XAxis key="x" dataKey="date" tickFormatter={shortDay} minTickGap={28} {...axis} />,
    <YAxis key="y" allowDecimals={false} {...axis} />,
    <Tooltip key="tip" cursor={{ fill: "#f5f1ec" }} labelFormatter={value => showDate(String(value))} formatter={value => [value, label]}
      contentStyle={{ borderRadius: 12, fontSize: 13 }} itemStyle={{ color: "#292524" }} />,
  ];
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <figure className="min-w-0">
        <figcaption className="mb-2 text-sm font-semibold text-secondary">Responses each day</figcaption>
        <ResponsiveContainer width="100%" height={210}>
          <BarChart {...common} barCategoryGap={2}>
            {parts("Responses")}
            <Bar dataKey="responses" fill={COLOR} radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </figure>
      <figure className="min-w-0">
        <figcaption className="mb-2 text-sm font-semibold text-secondary">Total responses so far</figcaption>
        <ResponsiveContainer width="100%" height={210}>
          <LineChart {...common}>
            {parts("Total")}
            <Line type="linear" dataKey="total" stroke={COLOR} strokeWidth={2} dot={trend.length < 15 ? { r: 4, fill: COLOR, strokeWidth: 0 } : false}
              activeDot={{ r: 5 }} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </figure>
    </div>
  );
}

const count = (value: number, word: string) => `${value.toLocaleString("en-US")} ${word}${value === 1 ? "" : "s"}`;

/** One question: a bar per answer, labeled with its count and percent, or the list of texts. */
export function QuestionResult({ number, question }: { number: number; question: CampaignQuestionResult }) {
  const isDate = question.type === "date";
  return (
    <div className="min-w-0 rounded-2xl border border-border bg-white p-5">
      <h4 className="break-words font-semibold text-secondary">{number}. {question.text}</h4>
      <p className="mb-3 text-sm text-muted-foreground">
        {count(question.answered, "answer")}
        {question.total !== null && <> · Total <strong className="text-secondary">{question.total.toLocaleString("en-US")}</strong> · Average <strong className="text-secondary">{question.average}</strong></>}
        {question.type === "multiple" && question.answered > 0 && " · members could choose more than one"}
      </p>
      {question.type === "text" ? (
        <ul className="max-h-64 space-y-2 overflow-y-auto">
          {question.answers.map((answer, index) => (
            <li key={index} className="rounded-xl bg-gray-50 p-3 text-sm">
              <p className="whitespace-pre-line break-words">{answer.text}</p>
              <p className="mt-1 text-xs text-muted-foreground">{answer.member}</p>
            </li>
          ))}
        </ul>
      ) : (
        <ul className="max-h-80 space-y-2.5 overflow-y-auto">
          {question.counts.map(row => (
            <li key={row.label} className="text-sm" title={`${isDate ? showDate(row.label) : row.label}: ${count(row.count, "member")}, ${row.percent}%`}>
              <div className="flex justify-between gap-3">
                <span className="min-w-0 break-words">{isDate ? showDate(row.label) : row.label}</span>
                <span className="shrink-0 text-muted-foreground"><strong className="text-secondary">{row.count}</strong> · {row.percent}%</span>
              </div>
              <div className="mt-1 h-2.5 rounded-r bg-gray-100"><div className="h-full rounded-r" style={{ width: `${row.percent}%`, background: COLOR }} /></div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
