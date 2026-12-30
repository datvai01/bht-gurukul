import { useEffect, useState } from "react";
import { AlertTriangle, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { adminApi, type DeletionPlan } from "@/lib/adminApi";
import { errorMessage } from "@/lib/errors";

// Deleting a member deletes their students; deleting a student deletes the member once no other
// child is linked. The server works out the exact list, which staff see before confirming.

type Props = { memberIds?: number[]; studentCodes?: string[]; onClose: () => void; onDeleted: () => void };

const TYPE_TO_CONFIRM = 5; // larger deletes need the word typed
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export function DeleteRecordsDialog({ memberIds, studentCodes, onClose, onDeleted }: Props) {
  const [deleteLinkedMembers, setDeleteLinkedMembers] = useState(true);
  const [plan, setPlan] = useState<DeletionPlan | null>(null);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [review, setReview] = useState(0);
  const byStudent = !!studentCodes?.length;

  useEffect(() => {
    let cancelled = false;
    setPlan(null);
    adminApi.records.previewDelete({ memberIds, studentCodes, deleteLinkedMembers })
      .then(next => { if (!cancelled) setPlan(next); })
      .catch(err => { if (!cancelled) setError(errorMessage(err, "We could not check what will be deleted.")); });
    return () => { cancelled = true; };
  }, [memberIds, studentCodes, deleteLinkedMembers, review]);

  const total = (plan?.members.length ?? 0) + (plan?.students.length ?? 0);
  const needsWord = total > TYPE_TO_CONFIRM;
  const permanent = plan?.members.filter(member => member.permanent) ?? [];

  async function confirm() {
    if (!plan) return;
    setDeleting(true);
    setError("");
    try {
      const result = await adminApi.records.delete({ memberIds, studentCodes, deleteLinkedMembers, confirmation: plan.confirmation });
      toast.success(`Deleted ${count(result.deletedMembers, "member")} and ${count(result.deletedStudents, "student")}`);
      onDeleted();
    } catch (err) {
      setError(errorMessage(err, "The records could not be deleted."));
      if ((err as { status?: number }).status === 409) { setTyped(""); setReview(n => n + 1); }
    } finally {
      setDeleting(false);
    }
  }

  const list = (title: string, names: string[]) => names.length > 0 && (
    <div>
      <p className="font-semibold text-secondary">{title}</p>
      <ul className="mt-1 max-h-32 overflow-y-auto rounded-lg border border-border bg-gray-50 px-3 py-1.5 text-xs text-secondary">
        {names.map(name => <li key={name} className="py-0.5">{name}</li>)}
      </ul>
    </div>
  );

  return (
    <AlertDialog open onOpenChange={open => { if (!open && !deleting) onClose(); }}>
      <AlertDialogContent className="max-h-[92vh] overflow-y-auto" data-testid="dialog-delete-records">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2"><AlertTriangle className="h-5 w-5 text-red-600" />
            {plan ? `Delete ${[plan.members.length && count(plan.members.length, "member"), plan.students.length && count(plan.students.length, "student")].filter(Boolean).join(" and ")}?` : "Delete records?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            Their registrations, enrollments, attendance and payment records are deleted too. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3 text-sm">
          {byStudent && (
            <label className="flex items-start gap-2 text-secondary">
              <input type="checkbox" checked={deleteLinkedMembers} disabled={deleting} onChange={e => setDeleteLinkedMembers(e.target.checked)} className="mt-0.5 h-4 w-4 accent-red-600" data-testid="checkbox-delete-linked-members" />
              <span>Also delete the linked member when they have no other students</span>
            </label>
          )}
          {!plan && !error && <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Checking linked records…</p>}
          {plan && (
            <>
              {list(`Members (${plan.members.length})`, plan.members.map(member => `${member.name} (${member.memberCode ?? `#${member.id}`})`))}
              {list(`Students (${plan.students.length})`, plan.students.map(student => `${student.name} (${student.studentCode})`))}
              {plan.keptMembers.some(member => member.otherStudents > 0) && (
                <p className="text-xs text-muted-foreground">
                  Kept because they have other students: {plan.keptMembers.filter(member => member.otherStudents > 0).map(member => member.name).join(", ")}.
                </p>
              )}
              {(plan.recordedPayments > 0 || permanent.length > 0) && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-1">
                  {plan.recordedPayments > 0 && <p>Payment records totaling <strong>${plan.recordedPayments.toFixed(2)}</strong> will be lost. Export them first if you need them.</p>}
                  {permanent.length > 0 && <p>Permanent membership: {permanent.map(member => member.name).join(", ")}.</p>}
                </div>
              )}
              {needsWord && (
                <div>
                  <label htmlFor="confirm-delete" className="text-xs text-secondary">Type <strong>DELETE</strong> to confirm deleting {total} records</label>
                  <Input id="confirm-delete" value={typed} onChange={e => setTyped(e.target.value)} autoComplete="off" className="mt-1" />
                </div>
              )}
            </>
          )}
          {error && <p className="text-red-700" role="alert">{error}</p>}
        </div>
        <AlertDialogFooter>
          <Button variant="outline" onClick={onClose} disabled={deleting}>Cancel</Button>
          <Button onClick={confirm} disabled={!plan || total === 0 || deleting || (needsWord && typed.trim() !== "DELETE")}
            className="gap-1.5 bg-red-600 text-white hover:bg-red-700" data-testid="button-confirm-delete">
            {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />} Delete Permanently
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
