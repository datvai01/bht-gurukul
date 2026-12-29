import { useEffect, useState } from "react";
import { AlertCircle, Check, Landmark, Loader2, Pencil, Plus, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { adminApi, type MembershipFeeSettings, type MembershipType } from "@/lib/adminApi";

// Settings → Payments: the temple's membership types and fees, and which fee new members pay.

type Draft = { id: number | null; name: string; category: "annual" | "lifetime"; fee: string; years: string; isActive: boolean };

const NEW_TYPE: Draft = { id: null, name: "", category: "annual", fee: "", years: "", isActive: true };
const money = (fee: number | null) => fee === null ? "Not set" : `$${fee.toLocaleString("en-US", { minimumFractionDigits: fee % 1 ? 2 : 0 })}`;
const errorText = (err: unknown, fallback: string) => err instanceof Error ? err.message : fallback;

export function MembershipFeesCard() {
  const [settings, setSettings] = useState<MembershipFeeSettings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [choice, setChoice] = useState("fixed"); // membership type id, or "fixed"
  const [fixedFee, setFixedFee] = useState("");
  const [registrationError, setRegistrationError] = useState("");
  const [savingRegistration, setSavingRegistration] = useState(false);

  function apply(next: MembershipFeeSettings) {
    setSettings(next);
    setChoice(next.registrationTierId === null ? "fixed" : String(next.registrationTierId));
    setFixedFee(next.fixedFee === null ? "" : String(next.fixedFee));
  }
  useEffect(() => {
    adminApi.membershipFees.get().then(apply).catch(err => setError(errorText(err, "Could not load membership types.")));
  }, []);

  function edit(type: MembershipType) {
    setError("");
    setDraft({
      id: type.id, name: type.name, category: type.category, fee: type.fee === null ? "" : String(type.fee),
      years: type.payableWithinYears === null ? "" : String(type.payableWithinYears), isActive: type.isActive,
    });
  }

  async function saveType() {
    if (!draft) return;
    setSaving(true);
    setError("");
    const data = {
      name: draft.name, category: draft.category, fee: draft.fee.trim() === "" ? null : Number(draft.fee),
      payableWithinYears: draft.category === "lifetime" && draft.years.trim() ? Number(draft.years) : null, isActive: draft.isActive,
    };
    try {
      apply(draft.id === null ? await adminApi.membershipFees.add(data) : await adminApi.membershipFees.update(draft.id, data));
      toast.success("Membership type saved");
      setDraft(null);
    } catch (err) {
      setError(errorText(err, "Could not save the membership type."));
    } finally {
      setSaving(false);
    }
  }

  async function removeType(type: MembershipType) {
    if (!window.confirm(`Delete the membership type "${type.name}"?`)) return;
    setError("");
    try {
      apply(await adminApi.membershipFees.remove(type.id));
    } catch (err) {
      setError(errorText(err, "Could not delete the membership type."));
    }
  }

  async function saveRegistration() {
    setSavingRegistration(true);
    setRegistrationError("");
    try {
      if (choice === "fixed" && !fixedFee.trim()) throw new Error("Enter the annual fee for new members.");
      apply(await adminApi.membershipFees.setRegistration(choice === "fixed" ? { tierId: null, fixedFee: Number(fixedFee) } : { tierId: Number(choice) }));
      toast.success("New member fee saved");
    } catch (err) {
      setRegistrationError(errorText(err, "Could not save the new member fee."));
    } finally {
      setSavingRegistration(false);
    }
  }

  const registrationChanged = settings !== null && (choice !== (settings.registrationTierId === null ? "fixed" : String(settings.registrationTierId))
    || (choice === "fixed" && fixedFee !== (settings.fixedFee === null ? "" : String(settings.fixedFee))));

  const form = draft && (
    <div className="rounded-xl border border-primary/30 bg-primary/5 p-4 space-y-3" data-testid="membership-type-form">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="type-name">Name</Label>
          <Input id="type-name" value={draft.name} maxLength={80} autoFocus onChange={e => setDraft({ ...draft, name: e.target.value })} placeholder="e.g. Family Membership" className="rounded-xl bg-white" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="type-category">Kind</Label>
          <select id="type-category" value={draft.category} onChange={e => setDraft({ ...draft, category: e.target.value as Draft["category"] })}
            className="h-9 w-full rounded-xl border border-input bg-white px-3 text-sm">
            <option value="annual">Annual (ends December 31)</option>
            <option value="lifetime">Permanent (never expires)</option>
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="type-fee">{draft.category === "annual" ? "Fee per year ($)" : "Total fee ($)"}</Label>
          <Input id="type-fee" type="number" min={0} step="0.01" value={draft.fee} onChange={e => setDraft({ ...draft, fee: e.target.value })} placeholder="Not set" className="rounded-xl bg-white" />
        </div>
        {draft.category === "lifetime" && (
          <div className="space-y-1.5">
            <Label htmlFor="type-years">Payable within (years)</Label>
            <Input id="type-years" type="number" min={1} max={50} value={draft.years} onChange={e => setDraft({ ...draft, years: e.target.value })} placeholder="e.g. 5" className="rounded-xl bg-white" />
          </div>
        )}
      </div>
      <label className="flex items-center gap-2 text-sm text-secondary">
        <input type="checkbox" checked={draft.isActive} onChange={e => setDraft({ ...draft, isActive: e.target.checked })} className="h-4 w-4 accent-primary" />
        Offered to members (turn off to stop using it without losing past records)
      </label>
      {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" onClick={() => { setDraft(null); setError(""); }} disabled={saving} className="rounded-xl">Cancel</Button>
        <Button size="sm" onClick={saveType} disabled={saving} className="rounded-xl gap-1.5" data-testid="button-save-membership-type">
          {saving && <Loader2 className="h-4 w-4 animate-spin" />} Save
        </Button>
      </div>
    </div>
  );

  return (
    <div className="bg-white rounded-2xl border border-border p-6 space-y-5" data-testid="card-membership-fees">
      <div className="flex items-center gap-3">
        <div className="w-9 h-9 bg-amber-100 text-amber-700 rounded-xl flex items-center justify-center shrink-0"><Landmark className="w-4 h-4" /></div>
        <div>
          <h3 className="font-bold text-secondary">Membership Types and Fees</h3>
          <p className="text-xs text-muted-foreground">Changes apply to new charges and renewals. Amounts already recorded stay the same.</p>
        </div>
      </div>

      {!settings ? (
        error ? <p className="text-sm text-red-700" role="alert">{error}</p>
          : <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading membership types…</p>
      ) : (
        <>
          <ul className="divide-y divide-border rounded-xl border border-border">
            {settings.tiers.map(type => draft?.id === type.id ? <li key={type.id} className="p-2">{form}</li> : (
              <li key={type.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 text-sm">
                <div className="min-w-0 flex-1 basis-48">
                  <p className={`font-medium ${type.isActive ? "text-secondary" : "text-muted-foreground line-through"}`}>{type.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {type.category === "annual" ? "Annual" : `Permanent${type.payableWithinYears ? `, payable within ${type.payableWithinYears} years` : ""}`}
                    {" · "}{type.memberCount} member{type.memberCount === 1 ? "" : "s"}{type.isActive ? "" : " · not offered"}
                  </p>
                </div>
                <span className={`font-semibold tabular-nums ${type.fee === null ? "text-amber-700" : "text-secondary"}`}>
                  {money(type.fee)}{type.fee !== null && type.category === "annual" ? "/year" : ""}
                </span>
                <div className="flex gap-1">
                  <button type="button" onClick={() => edit(type)} aria-label={`Edit ${type.name}`} className="rounded-lg p-1.5 text-muted-foreground hover:bg-gray-100 hover:text-secondary"><Pencil className="h-4 w-4" /></button>
                  <button type="button" onClick={() => removeType(type)} disabled={type.memberCount > 0} aria-label={`Delete ${type.name}`}
                    title={type.memberCount > 0 ? "Members have this type. Turn it off instead." : undefined}
                    className="rounded-lg p-1.5 text-muted-foreground hover:bg-red-50 hover:text-red-600 disabled:opacity-30"><Trash2 className="h-4 w-4" /></button>
                </div>
              </li>
            ))}
          </ul>
          {draft?.id === null ? form : (
            <Button variant="outline" size="sm" onClick={() => { setError(""); setDraft(NEW_TYPE); }} className="rounded-xl gap-1.5"><Plus className="h-4 w-4" /> Add Membership Type</Button>
          )}
          {error && !draft && <p className="flex items-center gap-1.5 text-sm text-red-700" role="alert"><AlertCircle className="h-4 w-4" /> {error}</p>}

          <div className="border-t border-border pt-4 space-y-3">
            <div>
              <Label htmlFor="registration-type">Fee for new members who register a student</Label>
              <p className="text-xs text-muted-foreground mt-0.5">New members get this membership type. Existing members pay the fee of their own type.</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select id="registration-type" value={choice} onChange={e => { setChoice(e.target.value); setRegistrationError(""); }}
                className="h-9 rounded-xl border border-input bg-white px-3 text-sm" data-testid="select-registration-type">
                {settings.tiers.filter(type => type.category === "annual" && type.isActive).map(type => (
                  <option key={type.id} value={type.id} disabled={type.fee === null}>{type.name} ({type.fee === null ? "set a fee first" : `${money(type.fee)}/year`})</option>
                ))}
                <option value="fixed">Fixed amount, no type</option>
              </select>
              {choice === "fixed" && (
                <Input type="number" min={0} step="0.01" aria-label="Annual fee for new members" value={fixedFee}
                  onChange={e => { setFixedFee(e.target.value); setRegistrationError(""); }} placeholder="$ per year" className="w-32 rounded-xl" />
              )}
              <Button size="sm" onClick={saveRegistration} disabled={savingRegistration || !registrationChanged} className="rounded-xl gap-1.5" data-testid="button-save-registration-fee">
                {savingRegistration ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} Save
              </Button>
            </div>
            <p className="text-sm text-secondary">New members currently pay <span className="font-semibold">{money(settings.registrationFee)}</span>{settings.registrationFee === null ? ", so new memberships are blocked." : " per year."}</p>
            {registrationError && <p className="flex items-center gap-1.5 text-sm text-red-700" role="alert"><X className="h-4 w-4" /> {registrationError}</p>}
          </div>
        </>
      )}
    </div>
  );
}
