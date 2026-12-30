import { useEffect, useState, type ReactNode } from "react";
import { Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EMPLOYERS_LIST } from "@/components/StudentRegistrationForm";
import { adminApi, type MemberFormInput, type MembershipType } from "@/lib/adminApi";
import { templeYear } from "@/lib/membership";
import { formatMemberPhone } from "@/lib/validators";
import { showError, showLoadError } from "@/lib/errors";

// Add / Edit Member: every field on the temple's paper membership form. The server applies the
// full rules (shared with bulk update) and returns a message for each field to fix.

export type EditableMember = {
  id: number; name: string | null; firstName?: string | null; lastName?: string | null; email: string | null; phone: string | null;
  employer: string | null; address: string | null; membershipYear: number | null;
  tierId?: number | null; membershipStartDate?: string | null;
  addressLine1?: string | null; addressLine2?: string | null; city?: string | null; state?: string | null; postalCode?: string | null;
  spouseFirstName?: string | null; spouseLastName?: string | null; spouseEmail?: string | null; spousePhone?: string | null;
  pledgeAmount?: string | null; bylawsAffirmed?: boolean | null; affirmationSignature?: string | null; affirmationDate?: string | null;
};

const TEXT_FIELDS = [
  "firstName", "lastName", "email", "phone", "employer", "tierId", "membershipYear", "membershipStartDate",
  "addressLine1", "addressLine2", "city", "state", "postalCode",
  "spouseFirstName", "spouseLastName", "spouseEmail", "spousePhone", "pledgeAmount", "affirmationSignature", "affirmationDate",
] as const;
type Field = typeof TEXT_FIELDS[number];
type Form = Record<Field, string> & { bylawsAffirmed: boolean };

const CURRENT_YEAR = templeYear();
const phoneFields: Field[] = ["phone", "spousePhone"];

function initialForm(member: EditableMember | null): Form {
  const [first = "", ...rest] = (member?.name ?? "").trim().split(/\s+/);
  const form = Object.fromEntries(TEXT_FIELDS.map(key => {
    const value = member?.[key];
    return [key, value === null || value === undefined ? "" : phoneFields.includes(key) ? formatMemberPhone(String(value)) : String(value)];
  })) as Record<Field, string>;
  // Older records without split names fall back to splitting the full name at its first space.
  return { ...form, firstName: form.firstName || first, lastName: form.lastName || rest.join(" "), bylawsAffirmed: member?.bylawsAffirmed === true };
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="border-t border-border pt-4 first:border-t-0 first:pt-0">
      <legend className="float-left mb-3 w-full text-sm font-bold text-secondary">{title}</legend>
      <div className="clear-both grid grid-cols-1 gap-3 sm:grid-cols-2">{children}</div>
    </fieldset>
  );
}

export function MemberFormModal({ editing, onClose, onSaved }: { editing: EditableMember | null; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState<Form>(() => initialForm(editing));
  const [types, setTypes] = useState<MembershipType[]>([]);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    adminApi.membershipFees.get().then(settings => setTypes(settings.tiers)).catch(err => showLoadError(err, "The membership types could not be loaded."));
  }, []);

  const type = types.find(candidate => String(candidate.id) === form.tierId) ?? null;
  const permanent = type?.category === "lifetime";

  function set(key: Field, value: string) {
    setForm(prev => ({ ...prev, [key]: phoneFields.includes(key) ? formatMemberPhone(value) : value }));
    setErrors(prev => ({ ...prev, [key]: "" }));
  }

  function chooseType(id: string) {
    const next = types.find(candidate => String(candidate.id) === id);
    setErrors(prev => ({ ...prev, tierId: "", membershipYear: "" }));
    setForm(prev => ({
      ...prev, tierId: id,
      // Leaving a permanent type: go back to an ordinary year.
      membershipYear: next?.category !== "lifetime" && Number(prev.membershipYear) > CURRENT_YEAR + 1 ? String(CURRENT_YEAR) : prev.membershipYear,
      pledgeAmount: next?.category === "lifetime" ? prev.pledgeAmount || (next.fee === null ? "" : String(next.fee)) : prev.pledgeAmount,
    }));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const required = { firstName: "First name", lastName: "Last name", email: "Email", phone: "Phone" } as const;
    const missing = Object.fromEntries(Object.entries(required).filter(([key]) => !form[key as Field].trim()).map(([key, label]) => [key, `${label} is required.`]));
    setErrors(missing);
    if (Object.keys(missing).length) return;
    setSaving(true);
    const optional = (value: string) => value.trim() || null;
    const data: MemberFormInput = {
      ...Object.fromEntries(TEXT_FIELDS.map(key => [key, optional(form[key])])),
      firstName: form.firstName, lastName: form.lastName, email: form.email, phone: form.phone,
      tierId: form.tierId ? Number(form.tierId) : null,
      membershipYear: permanent ? undefined : form.membershipYear ? Number(form.membershipYear) : null,
      // Unticked means "not on record" unless a signed form was recorded before.
      bylawsAffirmed: form.bylawsAffirmed ? true : editing?.bylawsAffirmed == null ? undefined : false,
      isExistingMember: true, policyAgreed: true,
    };
    try {
      if (editing) await adminApi.members.fullUpdate(editing.id, data);
      else await adminApi.members.create(data);
      toast.success(editing ? "Member updated" : "Member added");
      onSaved();
    } catch (err) {
      const fields = (err as { fields?: Record<string, string> }).fields;
      if (fields) setErrors(fields);
      showError(err, "The member could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  const field = (key: Field, label: string, props: React.ComponentProps<typeof Input> & { required?: boolean; wide?: boolean; hint?: string } = {}) => {
    const { required, wide, hint, ...input } = props;
    return (
      <div className={wide ? "sm:col-span-2" : ""}>
        <label htmlFor={`member-${key}`} className="mb-1 block text-sm font-medium text-secondary">{label}{required && <span className="text-red-500"> *</span>}</label>
        <Input id={`member-${key}`} value={form[key]} onChange={event => set(key, event.target.value)} aria-invalid={!!errors[key]}
          className={errors[key] ? "border-red-400" : ""} {...input} />
        {errors[key] ? <p className="mt-1 text-xs text-red-600" role="alert">{errors[key]}</p> : hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
      </div>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-label={editing ? "Edit Member" : "Add New Member"} className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white shadow-2xl">
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-border bg-white px-6 py-4">
          <h2 className="text-lg font-bold text-secondary">{editing ? "Edit Member" : "Add New Member"}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="flex h-8 w-8 items-center justify-center rounded-full hover:bg-gray-100"><X className="h-4 w-4 text-muted-foreground" /></button>
        </div>
        <form onSubmit={submit} noValidate className="space-y-5 p-6">
          <Section title="Member">
            {field("firstName", "First Name", { required: true, placeholder: "Anita" })}
            {field("lastName", "Last Name", { required: true, placeholder: "Sharma" })}
            {field("email", "Email", { required: true, type: "email", placeholder: "anita@example.com" })}
            {field("phone", "Phone", { required: true, type: "tel", placeholder: "(614) 555-0142", maxLength: 18 })}
            {field("employer", "Employer", { wide: true, list: "member-employers" })}
            <datalist id="member-employers">{EMPLOYERS_LIST.filter(name => !name.startsWith("Other")).map(name => <option key={name} value={name} />)}</datalist>
          </Section>

          <Section title="Address">
            {editing?.address && !editing.addressLine1 && (
              <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 sm:col-span-2">On file: {editing.address}. This is not a complete address; enter it below to replace it.</p>
            )}
            {field("addressLine1", "Street Address", { wide: true, placeholder: "123 Maple Dr" })}
            {field("addressLine2", "Address Line 2", { placeholder: "Apt 4" })}
            {field("city", "City", { placeholder: "Powell" })}
            {field("state", "State", { placeholder: "OH", maxLength: 2 })}
            {field("postalCode", "ZIP", { placeholder: "43065", maxLength: 10 })}
          </Section>

          <Section title="Spouse">
            {field("spouseFirstName", "First Name")}
            {field("spouseLastName", "Last Name")}
            {field("spouseEmail", "Email", { type: "email" })}
            {field("spousePhone", "Phone", { type: "tel", maxLength: 18 })}
          </Section>

          <Section title="Membership">
            <div>
              <label htmlFor="member-tierId" className="mb-1 block text-sm font-medium text-secondary">Membership Type</label>
              <select id="member-tierId" value={form.tierId} onChange={event => chooseType(event.target.value)}
                className={`h-9 w-full rounded-md border bg-white px-3 text-sm ${errors.tierId ? "border-red-400" : "border-input"}`}>
                <option value="">Not recorded</option>
                {types.filter(candidate => candidate.isActive || String(candidate.id) === form.tierId).map(candidate => (
                  <option key={candidate.id} value={candidate.id}>{candidate.name}{candidate.fee === null ? "" : ` ($${candidate.fee.toLocaleString("en-US")}${candidate.category === "annual" ? "/year" : ""})`}</option>
                ))}
              </select>
              {errors.tierId ? <p className="mt-1 text-xs text-red-600" role="alert">{errors.tierId}</p> : <p className="mt-1 text-xs text-muted-foreground">Types and fees are set in Settings → Payments.</p>}
            </div>
            {permanent ? (
              <>
                {field("pledgeAmount", "Pledge Amount ($)", { type: "number", min: 0, step: "0.01", hint: type.payableWithinYears ? `Payable within ${type.payableWithinYears} years. Never expires.` : "Never expires." })}
              </>
            ) : field("membershipYear", "Membership Year", { type: "number", min: 2000, max: CURRENT_YEAR + 1, placeholder: String(CURRENT_YEAR), hint: "Valid through December 31 of this year." })}
            {field("membershipStartDate", "Membership Start Date", { type: "date" })}
          </Section>

          <Section title="Signed Membership Form">
            <label className="flex items-start gap-2 text-sm text-secondary sm:col-span-2">
              <input type="checkbox" checked={form.bylawsAffirmed} onChange={event => setForm(prev => ({ ...prev, bylawsAffirmed: event.target.checked }))} className="mt-0.5 h-4 w-4 accent-primary" />
              Agreed to abide by the Society's Constitution and Bylaws
            </label>
            {field("affirmationSignature", "Signed By")}
            {field("affirmationDate", "Signature Date", { type: "date" })}
          </Section>

          <div className="flex gap-3 pt-2">
            <Button type="button" variant="outline" onClick={onClose} className="flex-1">Cancel</Button>
            <Button type="submit" disabled={saving} className="flex-1">{saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{editing ? "Save Changes" : "Add Member"}</Button>
          </div>
        </form>
      </div>
    </div>
  );
}
