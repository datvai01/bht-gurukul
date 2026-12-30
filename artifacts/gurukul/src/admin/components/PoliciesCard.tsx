import { useEffect, useState } from "react";
import { AlertCircle, Check, ExternalLink, Loader2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { PolicyText } from "@/components/PolicyText";
import { adminApi } from "@/lib/adminApi";
import { fetchPolicies, POLICIES_KEY, POLICIES_URL } from "@/lib/policies";
import { errorMessage } from "@/lib/errors";

/** Settings → Policies: edits the text parents read and agree to when they register a student. */
export function PoliciesCard() {
  const [text, setText] = useState("");
  const [savedText, setSavedText] = useState<string | null>(null); // null until loaded
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    fetchPolicies()
      .then(policies => { setText(policies.text); setSavedText(policies.text); setUpdatedAt(policies.updatedAt); })
      .catch(err => setError(errorMessage(err, "The policies could not be loaded.")));
  }, []);

  async function save() {
    setSaving(true);
    setError("");
    try {
      await adminApi.settings.saveAll({ [POLICIES_KEY]: text });
      setSavedText(text);
      setUpdatedAt(new Date().toISOString());
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (err) {
      setError(errorMessage(err, "The policies could not be saved."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="bg-white rounded-2xl border border-border p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 bg-green-100 text-green-700 rounded-xl flex items-center justify-center shrink-0"><ShieldCheck className="w-4 h-4" /></div>
          <div>
            <h3 className="font-bold text-secondary">Gurukul Policies</h3>
            <p className="text-xs text-muted-foreground">
              Parents read and agree to these when they register a student. Changes show on the website as soon as you save.
            </p>
          </div>
        </div>
        <a href={POLICIES_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
          View the policies page <ExternalLink className="w-3.5 h-3.5" />
        </a>
      </div>

      {savedText !== null && !updatedAt && (
        <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          This is starter text. Please review it, change what does not match your rules, and save.
        </p>
      )}
      {error && (
        <p role="alert" className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <AlertCircle className="w-4 h-4 shrink-0" /> {error}
        </p>
      )}

      {savedText === null ? (
        !error && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="w-4 h-4 animate-spin" /> Loading policies…</p>
      ) : (
        <>
          <div className="grid gap-5 lg:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="policies-text">Policy text</Label>
              <Textarea
                id="policies-text"
                value={text}
                onChange={event => setText(event.target.value)}
                maxLength={20000}
                className="h-[32rem] rounded-xl font-mono text-sm leading-relaxed"
              />
              <p className="text-xs text-muted-foreground">
                Start a line with <code className="font-semibold"># </code> for a heading or <code className="font-semibold">- </code> for a bullet point.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label>How parents see it</Label>
              <div className="h-[32rem] overflow-y-auto rounded-xl border border-border p-5 text-sm">
                <PolicyText text={text} />
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-3">
            {updatedAt && (
              <span className="text-xs text-muted-foreground">
                Last saved {new Date(updatedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}
              </span>
            )}
            {text !== savedText && (
              <Button variant="outline" className="rounded-xl" disabled={saving} onClick={() => setText(savedText)}>Undo changes</Button>
            )}
            <Button className="rounded-xl gap-2" disabled={saving || !text.trim() || (text === savedText && !!updatedAt)} onClick={() => void save()}>
              {saving ? <><Loader2 className="w-4 h-4 animate-spin" /> Saving…</> : saved ? <><Check className="w-4 h-4" /> Saved!</> : "Save Policies"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
