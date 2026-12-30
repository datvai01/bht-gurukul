import { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Download, FileSpreadsheet, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { adminApi, type BulkGuide, type BulkPreview } from "@/lib/adminApi";
import { errorMessage } from "@/lib/errors";

// Member Management → Bulk Update: download an Excel file, edit it, upload it, review, apply.

type Props = { selectedIds: number[]; onClose: () => void; onApplied: () => void };

const ACTION = {
  add: { label: "Add", style: "bg-green-100 text-green-800" },
  update: { label: "Update", style: "bg-blue-100 text-blue-800" },
  none: { label: "No change", style: "bg-gray-100 text-gray-700" },
  error: { label: "Skipped", style: "bg-red-100 text-red-800" },
} as const;
const ROW_LIMIT = 300;

export function BulkUpdateDialog({ selectedIds, onClose, onApplied }: Props) {
  const [guide, setGuide] = useState<BulkGuide | null>(null);
  const [showGuide, setShowGuide] = useState(false);
  const [downloading, setDownloading] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<BulkPreview | null>(null);
  const [busy, setBusy] = useState<"check" | "apply" | null>(null);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => { adminApi.records.bulkGuide().then(setGuide).catch(err => setError(errorMessage(err, "The guidelines could not be loaded."))); }, []);

  async function download(kind: "all" | "selected" | "blank") {
    setDownloading(kind);
    setError("");
    try {
      const blob = await adminApi.records.bulkFile(kind === "selected" ? { memberIds: selectedIds } : kind === "blank" ? { blank: true } : {});
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = kind === "blank" ? "bht-members-students-blank.xlsx" : `bht-members-students-${new Date().toLocaleDateString("en-CA")}.xlsx`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(errorMessage(err, "The Excel file could not be created."));
    } finally {
      setDownloading("");
    }
  }

  async function check(next: File) {
    setFile(next);
    setPreview(null);
    setError("");
    setBusy("check");
    try {
      setPreview(await adminApi.records.bulkPreview(next));
    } catch (err) {
      setError(errorMessage(err, "The file could not be checked."));
    } finally {
      setBusy(null);
    }
  }

  async function applyChanges() {
    if (!file || !preview) return;
    setBusy("apply");
    setError("");
    try {
      const { summary } = await adminApi.records.bulkApply(file, preview.digest);
      toast.success(`${summary.members.add + summary.students.add} added, ${summary.members.update + summary.students.update} updated`);
      onApplied();
    } catch (err) {
      const message = errorMessage(err, "The changes could not be applied.");
      if ((err as { status?: number }).status === 409) await check(file); // show the up-to-date changes
      setError(message);
    } finally {
      setBusy(null);
    }
  }

  const { members, students } = preview?.summary ?? {};
  const toApply = members && students ? members.add + members.update + students.add + students.update : 0;
  const errors = members && students ? members.error + students.error : 0;

  const columns = (title: string, list: BulkGuide["members"]) => (
    <div>
      <p className="mb-1 font-semibold text-secondary">{title}</p>
      <div className="fit-table-wrap rounded-lg border border-border">
        <table className="fit-table w-full text-xs">
          <thead className="bg-gray-50 text-left text-muted-foreground"><tr>{["Column", "Required", "What to enter", "Example"].map(h => <th key={h} className="px-2.5 py-1.5 font-semibold">{h}</th>)}</tr></thead>
          <tbody>{list.map(column => (
            <tr key={column.header} className="border-t border-border align-top">
              <td data-label="Column" className="whitespace-nowrap px-2.5 py-1.5 font-medium text-secondary">{column.header}</td>
              <td data-label="Required" className={`px-2.5 py-1.5 ${column.required ? "font-semibold text-red-700" : "text-muted-foreground"}`}>{column.required ? "Required" : "Optional"}</td>
              <td data-label="What to enter" className="px-2.5 py-1.5 text-secondary">{column.guide}</td>
              <td data-label="Example" className="whitespace-nowrap px-2.5 py-1.5 text-muted-foreground">{column.example}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );

  return (
    <Dialog open onOpenChange={open => { if (!open && busy !== "apply") onClose(); }}>
      <DialogContent className="max-w-3xl max-h-[92vh] overflow-y-auto" data-testid="dialog-bulk-update">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><FileSpreadsheet className="h-5 w-5 text-primary" /> Bulk Update</DialogTitle>
          <DialogDescription>Update or add many members and students at once with an Excel file. Nothing is saved until you review and apply.</DialogDescription>
        </DialogHeader>

        <div className="space-y-5 text-sm">
          <section className="space-y-2">
            <h3 className="font-semibold text-secondary">1. Download the file</h3>
            <div className="flex flex-wrap gap-2">
              {([["all", "All members and students"], ...(selectedIds.length ? [["selected", `${selectedIds.length} selected, with their students`]] : []), ["blank", "Blank file for additions"]] as ["all" | "selected" | "blank", string][]).map(([kind, label]) => (
                <Button key={kind} variant="outline" size="sm" onClick={() => download(kind)} disabled={!!downloading} className="gap-1.5 rounded-xl">
                  {downloading === kind ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} {label}
                </Button>
              ))}
            </div>
          </section>

          <section className="space-y-2">
            <h3 className="font-semibold text-secondary">2. Edit it in Excel</h3>
            {guide && (
              <>
                <p className="text-secondary">
                  Required when adding a member: <strong>{guide.members.filter(c => c.required).map(c => c.header).join(", ")}</strong>.
                  Required when adding a student: <strong>{guide.students.filter(c => c.required).map(c => c.header).join(", ")}</strong>, plus the parent's Member ID or Member Phone.
                </p>
                <p className="text-secondary">To update someone, keep their ID and change only the cells you need. Blank cells keep the current value.</p>
                <button type="button" onClick={() => setShowGuide(v => !v)} aria-expanded={showGuide} className="flex items-center gap-1 font-medium text-primary hover:underline">
                  {showGuide ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />} {showGuide ? "Hide" : "Show"} all guidelines
                </button>
                {showGuide && (
                  <div className="space-y-3 rounded-xl border border-border p-3">
                    <ul className="list-disc space-y-1 pl-5 text-secondary">{guide.rules.map(rule => <li key={rule}>{rule}</li>)}</ul>
                    {columns("Members sheet", guide.members)}
                    {columns("Students sheet", guide.students)}
                  </div>
                )}
              </>
            )}
          </section>

          <section className="space-y-2">
            <h3 className="font-semibold text-secondary">3. Upload and review</h3>
            <input ref={input} type="file" accept=".xlsx" className="hidden" data-testid="input-bulk-file"
              onChange={event => { const next = event.target.files?.[0]; event.target.value = ""; if (next) void check(next); }} />
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => input.current?.click()} disabled={busy !== null} className="gap-1.5 rounded-xl">
                {busy === "check" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />} {file ? "Choose another file" : "Choose Excel file"}
              </Button>
              {file && <span className="text-xs text-muted-foreground">{file.name}</span>}
            </div>
            {error && <p className="flex items-start gap-1.5 text-red-700" role="alert"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> {error}</p>}

            {preview && members && students && (
              <div className="space-y-3" data-testid="bulk-preview">
                <div className="grid gap-2 sm:grid-cols-2">
                  {([["Members", members], ["Students", students]] as const).map(([label, counts]) => (
                    <div key={label} className="rounded-xl border border-border bg-gray-50 px-3 py-2">
                      <p className="font-semibold text-secondary">{label}</p>
                      <p className="text-secondary">{counts.add} to add, {counts.update} to update{counts.none ? `, ${counts.none} unchanged` : ""}</p>
                      {counts.error > 0 && <p className="font-medium text-red-700">{counts.error} with errors, will be skipped</p>}
                    </div>
                  ))}
                </div>
                {preview.notes.map(note => <p key={note} className="text-xs text-amber-800">{note}</p>)}
                {preview.rows.length > 0 && (
                  <ul className="max-h-80 divide-y divide-border overflow-y-auto rounded-xl border border-border">
                    {[...preview.rows].sort((a, b) => Number(b.action === "error") - Number(a.action === "error")).slice(0, ROW_LIMIT).map(row => (
                      <li key={`${row.sheet}-${row.row}`} className="space-y-1 px-3 py-2 text-xs">
                        <p className="flex flex-wrap items-center gap-2">
                          <span className={`rounded-full px-2 py-0.5 font-medium ${ACTION[row.action].style}`}>{ACTION[row.action].label}</span>
                          <span className="font-semibold text-secondary">{row.label || "Unnamed"}</span>
                          <span className="text-muted-foreground">{row.sheet}, row {row.row}</span>
                        </p>
                        {row.errors.map(message => <p key={message} className="text-red-700">{message}</p>)}
                        {row.warnings.map(message => <p key={message} className="text-amber-800">{message}</p>)}
                        {row.action !== "error" && row.changes.length > 0 && (
                          <p className="text-secondary">
                            {row.changes.map((change, index) => (
                              <span key={change.field}>{index > 0 && "; "}{change.field}: {row.action === "update" && <><span className="text-muted-foreground line-through">{change.from || "blank"}</span>{" → "}</>}<strong>{change.to || "blank"}</strong></span>
                            ))}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {preview.rows.length > ROW_LIMIT && <p className="text-xs text-muted-foreground">Showing {ROW_LIMIT} of {preview.rows.length} rows, errors first. The counts above cover the whole file.</p>}
                {toApply === 0 && errors === 0 && <p className="flex items-center gap-1.5 text-green-800"><CheckCircle2 className="h-4 w-4" /> The file matches the current records. There is nothing to update.</p>}
              </div>
            )}
          </section>
        </div>

        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={onClose} disabled={busy === "apply"}>Cancel</Button>
          <Button onClick={applyChanges} disabled={!preview || toApply === 0 || busy !== null} className="gap-1.5" data-testid="button-apply-bulk">
            {busy === "apply" && <Loader2 className="h-4 w-4 animate-spin" />}
            {toApply ? `Apply ${toApply} change${toApply === 1 ? "" : "s"}${errors ? ` and skip ${errors}` : ""}` : "Apply"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
