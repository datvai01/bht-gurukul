import { useState, useEffect } from "react";
import { loadStripe } from "@stripe/stripe-js";
import {
  Elements,
  CardElement,
  useStripe,
  useElements,
} from "@stripe/react-stripe-js";
import { Button } from "@/components/ui/button";
import { Loader2, CreditCard, CheckCircle2, AlertCircle, ShieldCheck } from "lucide-react";
import type { RegistrationBalance } from "@/lib/adminApi";
import { apiFetch, errorMessage, failureFrom } from "@/lib/errors";

// ─── Types ────────────────────────────────────────────────────────────────────

interface PaymentFormProps {
  studentCode:   string;
  studentName:   string;
  // Server-computed outstanding balance; the server charges this amount, never a client total.
  balance:       RegistrationBalance;
  onPaymentDone: (success: boolean, paymentIntentId?: string) => void;
}

// ─── Inner card form (must be inside <Elements>) ──────────────────────────────

function CardForm({
  studentCode,
  studentName,
  totalCents,
  description,
  onPaymentDone,
}: {
  studentCode:   string;
  studentName:   string;
  totalCents:    number;
  description:   string;
  onPaymentDone: (success: boolean, paymentIntentId?: string) => void;
}) {
  const stripe   = useStripe();
  const elements = useElements();

  const [processing, setProcessing] = useState(false);
  const [error,      setError]      = useState<string | null>(null);
  const [cardReady,  setCardReady]  = useState(false);

  async function handlePay(e: React.FormEvent) {
    e.preventDefault();
    if (!stripe || !elements) return;

    setProcessing(true);
    setError(null);

    try {
      const res = await apiFetch("/api/payments/create-intent", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ amount: totalCents, studentCode, studentName, description }),
      });

      const data = await res.json() as { clientSecret?: string; error?: string; notConfigured?: boolean };

      if (data.notConfigured) {
        // Gateway not configured — surface the friendly message, log technical detail
        console.error("Payment gateway not configured on server.");
        setError("Online payment is currently unavailable. Please visit the temple registration desk to complete your payment and registration.");
        return;
      }

      if (!res.ok || !data.clientSecret) {
        console.error("Payment intent creation failed:", data.error);
        setError("Online payment is currently unavailable. Please visit the temple registration desk to complete your payment and registration.");
        return;
      }

      const card = elements.getElement(CardElement);
      if (!card) { setError("The card form is still loading. Wait a moment and try again."); return; }

      const { error: stripeError, paymentIntent } = await stripe.confirmCardPayment(data.clientSecret, {
        payment_method: { card },
      });

      if (stripeError) {
        setError(stripeError.message ?? "Your card was not accepted. Check the card details or try another card.");
      } else if (paymentIntent?.status === "succeeded") {
        onPaymentDone(true, paymentIntent.id);
      } else {
        setError("The payment was not completed. Please try again.");
      }
    } catch (err) {
      setError(errorMessage(err, "The payment could not be completed."));
    } finally {
      setProcessing(false);
    }
  }

  return (
    <form onSubmit={handlePay} className="space-y-4">
      <div className="border border-border rounded-xl px-4 py-3 bg-gray-50 focus-within:border-primary transition-colors">
        <CardElement
          onChange={e => { setCardReady(e.complete); setError(null); }}
          options={{
            style: {
              base:    { fontSize: "16px", color: "#1a1a1a", "::placeholder": { color: "#9ca3af" } },
              invalid: { color: "#ef4444" },
            },
          }}
        />
      </div>

      {error && (
        <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          {error}
        </div>
      )}

      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <ShieldCheck className="w-3.5 h-3.5 text-green-600 shrink-0" />
        Your payment is secured and encrypted by Stripe.
      </div>

      <Button
        type="submit"
        disabled={processing || !stripe || !cardReady}
        className="w-full gap-2 h-12 text-base"
      >
        {processing
          ? <><Loader2 className="w-4 h-4 animate-spin" /> Processing…</>
          : <><CreditCard className="w-4 h-4" /> Pay ${(totalCents / 100).toFixed(2)}</>}
      </Button>
    </form>
  );
}

// ─── Outer component — loads Stripe and fetches publishable key ───────────────

export function StripePaymentForm({
  studentCode,
  studentName,
  balance,
  onPaymentDone,
}: PaymentFormProps) {
  const [stripePromise, setStripePromise] = useState<ReturnType<typeof loadStripe> | null>(null);
  const [loadError,     setLoadError]     = useState<string | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [notConfigured, setNotConfigured] = useState(false);

  const outstanding  = balance.items.filter(item => item.balance > 0);
  const totalDollars = balance.total;
  const totalCents   = Math.round(totalDollars * 100);
  const courseCount  = outstanding.filter(item => item.kind === "course").length;
  const description  = `Gurukul Registration — ${studentName} — ${courseCount} course(s)`;

  useEffect(() => {
    apiFetch("/api/payments/config")
      .then(async r => { if (!r.ok) throw await failureFrom(r); return r.json(); })
      .then((data: { publishableKey?: string }) => {
        const key = data.publishableKey ?? "";
        if (!key || key === "pk_test_placeholder" || key === "") {
          setNotConfigured(true);
        } else {
          setStripePromise(loadStripe(key));
        }
      })
      .catch((err) => {
        console.error("Payment gateway config load failed:", err);
        setLoadError("Online payment could not be loaded. Refresh the page, or pay at the Temple Administration Desk.");
      })
      .finally(() => setConfigLoading(false));
  }, []);

  return (
    <div className="space-y-5">
      {/* ── Order summary ── */}
      <div className="bg-white border border-border rounded-2xl overflow-hidden">
        <div className="px-5 py-4 bg-secondary/5 border-b border-border">
          <h3 className="font-bold text-secondary text-sm">Payment Summary</h3>
        </div>
        <div className="px-5 py-4 space-y-2.5 text-sm">
          {outstanding.map(item => (
            <div key={`${item.kind}-${item.id}`} className="flex justify-between gap-3">
              <span className="text-muted-foreground">{item.label}</span>
              <span className="font-medium">${item.balance.toFixed(2)}</span>
            </div>
          ))}
          <div className="border-t border-border pt-2.5 flex justify-between font-bold text-base">
            <span>Total Due</span>
            <span className="text-primary">${totalDollars.toFixed(2)}</span>
          </div>
        </div>
      </div>

      {/* ── Payment form ── */}
      {configLoading && (
        <div className="flex items-center justify-center gap-2 py-6 text-muted-foreground text-sm">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading payment gateway…
        </div>
      )}

      {!configLoading && (notConfigured || loadError) && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-5 space-y-3">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
            <p className="text-sm font-semibold text-amber-800">
              Online payment is currently unavailable. Please visit the temple registration desk to complete your payment and registration.
            </p>
          </div>
          <div className="text-sm text-amber-700 space-y-0.5 border-t border-amber-200 pt-3">
            <p><strong>Accepted at the desk:</strong> Zelle, Check, or Cash</p>
            <p><strong>Amount due:</strong> <span className="font-bold">${totalDollars.toFixed(2)}</span></p>
            <p><strong>Email:</strong> <a href="mailto:gurukul@bhtohio.org" className="underline">gurukul@bhtohio.org</a></p>
          </div>
          <Button className="w-full" onClick={() => onPaymentDone(false)}>
            I Understand — Finish Registration
          </Button>
        </div>
      )}

      {!configLoading && !notConfigured && !loadError && stripePromise && (
        <div className="bg-white border border-border rounded-2xl p-5 space-y-4">
          <div className="flex items-center gap-2">
            <CreditCard className="w-4 h-4 text-primary" />
            <h3 className="font-semibold text-sm text-secondary">Card Details</h3>
          </div>
          <Elements stripe={stripePromise}>
            <CardForm
              studentCode={studentCode}
              studentName={studentName}
              totalCents={totalCents}
              description={description}
              onPaymentDone={onPaymentDone}
            />
          </Elements>
        </div>
      )}
    </div>
  );
}

// ─── Payment success card ─────────────────────────────────────────────────────

export function PaymentSuccessCard({ amount }: { amount: number }) {
  return (
    <div className="bg-green-50 border border-green-200 rounded-2xl p-6 text-center space-y-2">
      <CheckCircle2 className="w-10 h-10 text-green-600 mx-auto" />
      <p className="font-bold text-green-800">Payment of ${amount.toFixed(2)} received!</p>
      <p className="text-sm text-green-700">
        Your payment is recorded on the registration.
      </p>
    </div>
  );
}
