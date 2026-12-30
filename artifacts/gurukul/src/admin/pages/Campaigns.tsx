import { useCallback, useEffect, useState } from "react";
import { useLocation } from "wouter";
import { BarChart2, Copy, Edit2, Loader2, Plus, Rocket, Trash2, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { adminApi, type CampaignRow } from "@/lib/adminApi";
import { showError, showLoadError } from "@/lib/errors";
import { showDate } from "@/lib/survey";
import { ConfirmDialog } from "../components/campaigns/ConfirmDialog";
import { LaunchDialog } from "../components/campaigns/LaunchDialog";
import { StatusBadge } from "../components/campaigns/StatusBadge";

// Interest surveys emailed to members. Each row offers only the actions that fit its status.

export default function Campaigns() {
  const [, navigate] = useLocation();
  const [campaigns, setCampaigns] = useState<CampaignRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [launching, setLaunching] = useState<CampaignRow | null>(null);
  const [closing, setClosing] = useState<CampaignRow | null>(null);
  const [deleting, setDeleting] = useState<CampaignRow | null>(null);
  const [copying, setCopying] = useState(0);

  const load = useCallback(async () => {
    try {
      setCampaigns((await adminApi.campaigns.list()).campaigns);
      setFailed(false);
    } catch (err) {
      setFailed(true);
      showLoadError(err, "The campaigns could not be loaded.");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function duplicate(campaign: CampaignRow) {
    setCopying(campaign.id);
    try {
      const { id } = await adminApi.campaigns.duplicate(campaign.id);
      toast.success("Copied as a new draft. Enter its name and dates.");
      navigate(`/admin/campaigns/${id}/edit`);
    } catch (err) {
      showError(err, "The campaign could not be duplicated.");
      setCopying(0);
    }
  }

  if (!campaigns && !failed) return <div className="flex h-64 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>;

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h2 className="text-xl font-bold text-secondary">Campaigns</h2>
          <p className="text-sm text-muted-foreground">Ask members about temple activities and see their answers.</p>
        </div>
        <Button onClick={() => navigate("/admin/campaigns/new")} className="gap-2 rounded-xl"><Plus className="h-4 w-4" /> Create Campaign</Button>
      </div>

      <div className="overflow-hidden rounded-2xl border border-border bg-white">
        <div className="fit-table-wrap">
          <table className="fit-table fit-table-wide w-full text-sm">
            <thead className="border-b border-border bg-gray-50">
              <tr>
                {["Campaign", "Start date", "End date", "Status", "Invitations", "Responses", "Response %", "Actions"].map(heading => (
                  <th key={heading} className="px-4 py-3 text-left font-semibold text-muted-foreground">{heading}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {!campaigns?.length && (
                <tr><td colSpan={8} className="py-12 text-center text-muted-foreground">
                  {failed ? "The campaigns could not be loaded. Refresh the page to try again." : "No campaigns yet. Click Create Campaign to start one."}
                </td></tr>
              )}
              {campaigns?.map(campaign => {
                const { id, status } = campaign;
                const launched = status === "active" || status === "completed";
                return (
                  <tr key={id} className="border-b border-border/50 hover:bg-gray-50">
                    <td data-label="Campaign" className="px-4 py-3 font-medium text-secondary"><span>{campaign.name}</span></td>
                    <td data-label="Start date" className="px-4 py-3"><span>{showDate(campaign.startDate) || "—"}</span></td>
                    <td data-label="End date" className="px-4 py-3"><span>{showDate(campaign.endDate) || "—"}</span></td>
                    <td data-label="Status" className="px-4 py-3"><StatusBadge status={status} /></td>
                    <td data-label="Invitations" className="px-4 py-3"><span>{launched ? campaign.invited.toLocaleString("en-US") : "—"}</span></td>
                    <td data-label="Responses" className="px-4 py-3"><span>{launched ? campaign.responded.toLocaleString("en-US") : "—"}</span></td>
                    <td data-label="Response %" className="px-4 py-3">
                      <span>{launched && campaign.invited ? `${Math.round(campaign.responded / campaign.invited * 100)}%` : "—"}</span>
                    </td>
                    <td data-label="Actions" className="px-4 py-3">
                      <div className="flex flex-wrap gap-1.5">
                        {!launched && <Action icon={Edit2} label="Edit" onClick={() => navigate(`/admin/campaigns/${id}/edit`)} />}
                        {!launched && <Action icon={Rocket} label="Launch" onClick={() => setLaunching(campaign)} />}
                        {launched && <Action icon={BarChart2} label="View Results" onClick={() => navigate(`/admin/campaigns/${id}/results`)} />}
                        <Action icon={copying === id ? Loader2 : Copy} label="Duplicate" onClick={() => duplicate(campaign)} disabled={copying > 0} />
                        {status === "active" && <Action icon={XCircle} label="Close" onClick={() => setClosing(campaign)} />}
                        {status === "draft" && <Action icon={Trash2} label="Delete" onClick={() => setDeleting(campaign)} />}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {launching && <LaunchDialog campaign={launching} onClose={() => setLaunching(null)} onDone={() => { setLaunching(null); void load(); }} />}
      {closing && (
        <ConfirmDialog title="Close this campaign?" action="Close campaign" failure="The campaign could not be closed."
          description={`“${closing.name}” will stop taking answers now. The results are kept. A closed campaign cannot be opened again.`}
          onConfirm={async () => { await adminApi.campaigns.close(closing.id); toast.success("The campaign is closed."); await load(); }} onClose={() => setClosing(null)} />
      )}
      {deleting && (
        <ConfirmDialog title="Delete this draft?" action="Delete draft" failure="The campaign could not be deleted."
          description={`“${deleting.name}” and its questions will be deleted. This cannot be undone.`}
          onConfirm={async () => { await adminApi.campaigns.remove(deleting.id); toast.success("The draft was deleted."); await load(); }} onClose={() => setDeleting(null)} />
      )}
    </div>
  );
}

function Action({ icon: Icon, label, onClick, disabled }: { icon: React.ElementType; label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled}
      className="inline-flex items-center gap-1 rounded-lg border border-border bg-white px-2 py-1 text-xs font-medium text-secondary hover:border-primary disabled:opacity-50">
      <Icon className="h-3.5 w-3.5" /> {label}
    </button>
  );
}
