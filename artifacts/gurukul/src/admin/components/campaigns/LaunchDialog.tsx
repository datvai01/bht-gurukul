import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { adminApi, type CampaignLaunchCheck } from "@/lib/adminApi";
import { errorMessage } from "@/lib/errors";
import { showDate } from "@/lib/survey";
import { TestModeNote } from "./StatusBadge";

type Props = { campaign: { id: number; name: string; status: string }; onClose: () => void; onDone: () => void };

const members = (count: number) => `${count.toLocaleString("en-US")} member${count === 1 ? "" : "s"}`;

/** Last check before a campaign goes out: who gets it, and now or on the start date. */
export function LaunchDialog({ campaign, onClose, onDone }: Props) {
  const [check, setCheck] = useState<CampaignLaunchCheck | null>(null);
  const [when, setWhen] = useState<"now" | "schedule">("now");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const scheduled = campaign.status === "scheduled";

  useEffect(() => {
    adminApi.campaigns.launchCheck(campaign.id).then(result => {
      setCheck(result);
      if (result.canSchedule && !scheduled) setWhen("schedule");
    }).catch(err => setError(errorMessage(err, "The campaign could not be checked.")));
  }, [campaign.id, scheduled]);

  async function launch() {
    setBusy(true);
    setError("");
    try {
      const result = await adminApi.campaigns.launch(campaign.id, when);
      toast.success(result.status === "active"
        ? `The campaign is active. Invitations are going out to ${members(result.invited ?? 0)}.`
        : `The campaign is scheduled for ${showDate(check!.startDate)}.`);
      onDone();
    } catch (err) {
      setError(errorMessage(err, "The campaign could not be launched."));
      setBusy(false);
    }
  }

  const ready = check && !check.problem;
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-h-[92vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Launch campaign</DialogTitle>
          <DialogDescription>{campaign.name}</DialogDescription>
        </DialogHeader>
        {!check && !error && <Loader2 className="mx-auto h-6 w-6 animate-spin text-primary" />}
        {check?.problem && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800">{check.problem}</p>}
        {ready && (
          <div className="space-y-4 text-sm">
            <p><span className="font-semibold">{members(check.recipients)}</span> will each receive an email with their own survey link. They can answer until {showDate(check.endDate, "long")}.</p>
            {check.missing.length > 0 && (
              <details className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-900">
                <summary className="cursor-pointer">{members(check.missing.length)} will not be invited because no valid email address is on file</summary>
                <p className="mt-2 max-h-32 overflow-y-auto">{check.missing.join(", ")}</p>
              </details>
            )}
            <div role="radiogroup" aria-label="When to launch" className="space-y-2">
              <When checked={when === "now"} onChange={() => setWhen("now")} title="Launch now"
                detail={check.canSchedule ? "Emails go out right away, and today becomes the start date." : "Emails go out right away."} />
              {check.canSchedule && !scheduled && (
                <When checked={when === "schedule"} onChange={() => setWhen("schedule")} title={`Schedule for ${showDate(check.startDate, "long")}`}
                  detail="Emails go out by themselves from 8:00 AM that day." />
              )}
            </div>
            <p className="text-muted-foreground">Once a campaign is launched, its questions and email can no longer be changed.</p>
            {check.testMode && <TestModeNote />}
          </div>
        )}
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          {ready && (
            <Button onClick={launch} disabled={busy} className="gap-2">
              {busy && <Loader2 className="h-4 w-4 animate-spin" />} {when === "now" ? `Send ${members(check.recipients)} an invitation` : "Schedule"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function When({ checked, onChange, title, detail }: { checked: boolean; onChange: () => void; title: string; detail: string }) {
  return (
    <label className={`flex cursor-pointer gap-3 rounded-xl border p-3 ${checked ? "border-primary bg-primary/5" : "border-border"}`}>
      <input type="radio" name="when" checked={checked} onChange={onChange} className="mt-1 accent-[#c2410c]" />
      <span><span className="block font-semibold text-secondary">{title}</span><span className="text-muted-foreground">{detail}</span></span>
    </label>
  );
}
