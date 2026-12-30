import type { CampaignStatus } from "@/lib/adminApi";

const STATUS: Record<CampaignStatus, { label: string; style: string }> = {
  draft: { label: "Draft", style: "bg-gray-100 text-gray-700" },
  scheduled: { label: "Scheduled", style: "bg-blue-100 text-blue-800" },
  active: { label: "Active", style: "bg-green-100 text-green-800" },
  completed: { label: "Completed", style: "bg-orange-100 text-orange-900" },
};

export function StatusBadge({ status }: { status: CampaignStatus }) {
  return <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${STATUS[status].style}`}>{STATUS[status].label}</span>;
}

/** Shown wherever a campaign could be sent from a computer that is not the live website. */
export function TestModeNote() {
  return (
    <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      This is a test system, so campaign emails are not sent to anyone. On the live website they go to members.
    </p>
  );
}
