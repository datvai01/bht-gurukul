import { useEffect, useState } from "react";
import { AlertCircle, Check, Eye, EyeOff, Loader2, Mail, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { adminApi, type EmailSettingsInput, type EmailSettingsView } from "@/lib/adminApi";
import { errorMessage } from "@/lib/errors";

// Settings → Email (super admin only): the SMTP server and sender used for every email the portal
// sends. The password is write-only: it is never shown again once saved.

const SECURITY_OPTIONS = [
  { value: "starttls", label: "STARTTLS (usually port 587)", secure: false },
  { value: "ssl", label: "SSL/TLS (usually port 465)", secure: true },
] as const;

export function EmailSettingsCard() {
  const [view, setView] = useState<EmailSettingsView | null>(null);
  const [form, setForm] = useState<EmailSettingsInput | null>(null);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saved, setSaved] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  function apply(next: EmailSettingsView) {
    setView(next);
    setForm({
      enabled: next.enabled, smtpHost: next.smtpHost, smtpPort: next.smtpPort, smtpSecure: next.smtpSecure,
      smtpUser: next.smtpUser, fromEmail: next.fromEmail, fromName: next.fromName,
    });
    setTestTo(prev => prev || next.superAdminCodeEmail);
  }

  useEffect(() => {
    adminApi.emailSettings.get().then(apply).catch(err => setLoadError(errorMessage(err, "The email settings could not be loaded.")));
  }, []);

  function update(patch: Partial<EmailSettingsInput>) {
    setForm(prev => prev ? { ...prev, ...patch } : prev);
    setSaved(false);
    setSaveError("");
  }

  async function save() {
    if (!form) return;
    setSaving(true);
    setSaveError("");
    try {
      apply(await adminApi.emailSettings.update({ ...form, ...(password ? { smtpPassword: password } : {}) }));
      setPassword("");
      setSaved(true);
      setTestResult(null);
    } catch (err) {
      setSaveError(errorMessage(err, "The email settings could not be saved."));
    } finally {
      setSaving(false);
    }
  }

  async function sendTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await adminApi.emailSettings.test(testTo.trim() || undefined);
      setTestResult({ ok: true, text: result.note ? `${result.note} (${result.route})` : `Test email sent to ${result.to} via ${result.route}.` });
    } catch (err) {
      setTestResult({ ok: false, text: errorMessage(err, "The test email could not be sent.") });
    } finally {
      setTesting(false);
    }
  }

  if (loadError) {
    return <div className="bg-white rounded-2xl border border-border p-6 text-sm text-red-700" role="alert">{loadError}</div>;
  }
  if (!view || !form) {
    return <div className="bg-white rounded-2xl border border-border p-6 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="w-4 h-4 animate-spin" /> Loading email settings…</div>;
  }

  const unsaved = JSON.stringify(form) !== JSON.stringify({
    enabled: view.enabled, smtpHost: view.smtpHost, smtpPort: view.smtpPort, smtpSecure: view.smtpSecure,
    smtpUser: view.smtpUser, fromEmail: view.fromEmail, fromName: view.fromName,
  }) || password !== "";

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
      <div className="bg-white rounded-2xl border border-border p-6 space-y-5 lg:col-span-2" data-testid="card-email-settings">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 bg-blue-100 text-blue-700 rounded-xl flex items-center justify-center shrink-0"><Mail className="w-4 h-4" /></div>
          <div>
            <h3 className="font-bold text-secondary">Email (SMTP) Settings</h3>
            <p className="text-xs text-muted-foreground">Used for verification codes, admin sign-in codes and Send Email. Super admin only.</p>
          </div>
        </div>

        <label className="flex items-start gap-3 rounded-xl border border-border p-3 cursor-pointer">
          <input type="checkbox" checked={form.enabled} onChange={e => update({ enabled: e.target.checked })}
            className="mt-0.5 w-4 h-4 accent-primary" data-testid="checkbox-email-enabled" />
          <span className="text-sm text-secondary">
            <span className="font-semibold">Send email through this SMTP server</span>
            <span className="block text-xs text-muted-foreground">When off, the server's environment settings are used instead.</span>
          </span>
        </label>

        <div className="grid sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="smtp-host">SMTP host</Label>
            <Input id="smtp-host" value={form.smtpHost} onChange={e => update({ smtpHost: e.target.value })} placeholder="smtp.gmail.com" className="rounded-xl" autoComplete="off" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="smtp-port">Port</Label>
              <Input id="smtp-port" type="number" min={1} max={65535} value={form.smtpPort}
                onChange={e => update({ smtpPort: Number(e.target.value) })} className="rounded-xl" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="smtp-security">Security</Label>
              <select id="smtp-security" value={form.smtpSecure ? "ssl" : "starttls"}
                onChange={e => {
                  const option = SECURITY_OPTIONS.find(o => o.value === e.target.value)!;
                  update({ smtpSecure: option.secure, smtpPort: option.secure ? 465 : 587 });
                }}
                className="w-full h-9 rounded-xl border border-input bg-background px-2 text-sm">
                {SECURITY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="smtp-user">Username</Label>
            <Input id="smtp-user" value={form.smtpUser} onChange={e => update({ smtpUser: e.target.value })} placeholder="gurukul@bhtohio.org" className="rounded-xl" autoComplete="off" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="smtp-password">Password</Label>
            <div className="relative">
              <Input id="smtp-password" type={showPassword ? "text" : "password"} value={password}
                onChange={e => { setPassword(e.target.value); setSaved(false); }}
                placeholder={view.passwordSet ? "Saved — leave blank to keep" : "SMTP password or app password"}
                className="rounded-xl pr-10" autoComplete="new-password" data-testid="input-smtp-password" />
              <button type="button" onClick={() => setShowPassword(v => !v)} aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-secondary">
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <p className="text-[11px] text-muted-foreground">Stored encrypted and never shown again. For Gmail, use an app password.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="from-email">Sender email</Label>
            <Input id="from-email" type="email" value={form.fromEmail} onChange={e => update({ fromEmail: e.target.value })} placeholder="gurukul@bhtohio.org" className="rounded-xl" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="from-name">Sender name</Label>
            <Input id="from-name" value={form.fromName} maxLength={100} onChange={e => update({ fromName: e.target.value })} placeholder="BHT Gurukul" className="rounded-xl" />
          </div>
        </div>

        {view.problem && (view.smtpHost || view.passwordSet) && (
          <p className="flex items-center gap-1.5 text-xs text-amber-800"><AlertCircle className="w-3.5 h-3.5" /> {view.problem}</p>
        )}
        {saveError && <p className="text-sm text-red-700" role="alert">{saveError}</p>}
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <p className="text-xs text-muted-foreground">
            {view.updatedAt ? `Last saved ${new Date(view.updatedAt).toLocaleString()}${view.updatedByName ? ` by ${view.updatedByName}` : ""}` : "Not saved yet"}
          </p>
          <Button onClick={save} disabled={saving || !unsaved} className="rounded-xl gap-2" data-testid="button-save-email-settings">
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : saved ? <Check className="w-4 h-4" /> : null}
            {saving ? "Saving…" : saved && !unsaved ? "Saved" : "Save Email Settings"}
          </Button>
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-border p-6 space-y-4">
        <div>
          <h3 className="font-bold text-secondary">Delivery status</h3>
          <p className="text-xs text-muted-foreground mt-1">Currently sending through:</p>
          <p className="text-sm font-medium text-secondary" data-testid="text-email-route">{view.activeRoute}</p>
        </div>
        <div className="rounded-xl bg-gray-50 border border-border p-3 text-xs text-muted-foreground">
          Super admin sign-in codes always go to <span className="font-semibold text-secondary">{view.superAdminCodeEmail}</span>.
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="test-to">Send a test email to</Label>
          <Input id="test-to" type="email" value={testTo} onChange={e => setTestTo(e.target.value)} className="rounded-xl" />
          <p className="text-[11px] text-muted-foreground">Uses the saved settings. Save your changes first.</p>
        </div>
        <Button variant="outline" onClick={sendTest} disabled={testing || unsaved} className="w-full rounded-xl gap-2" data-testid="button-send-test-email">
          {testing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} Send Test Email
        </Button>
        {testResult && (
          <p className={`text-sm ${testResult.ok ? "text-green-800" : "text-red-700"}`} role={testResult.ok ? "status" : "alert"}>{testResult.text}</p>
        )}
      </div>
    </div>
  );
}
