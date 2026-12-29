import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Loader2 } from "lucide-react";
import { PageHeader } from "@/components/layout/PageHeader";
import { PolicyText } from "@/components/PolicyText";
import { fetchPolicies, type Policies as PoliciesData } from "@/lib/policies";

export default function Policies() {
  const [policies, setPolicies] = useState<PoliciesData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    window.scrollTo(0, 0);
    fetchPolicies().then(setPolicies).catch(() => setFailed(true));
  }, []);

  return (
    <div className="min-h-screen bg-background pb-24">
      <PageHeader title="Gurukul Policies" description="What we ask of every student and family. Parents agree to these policies when they register a student." />
      <div className="max-w-3xl mx-auto px-4 sm:px-6 -mt-8 relative z-20">
        <div className="bg-white rounded-2xl border border-border shadow-lg p-6 sm:p-10">
          {failed ? (
            <p role="alert">
              The policies could not be loaded. Please try again, or <Link href="/contact" className="text-primary underline">contact us</Link>.
            </p>
          ) : !policies ? (
            <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="w-4 h-4 animate-spin" /> Loading policies…</p>
          ) : (
            <>
              <PolicyText text={policies.text} />
              {policies.updatedAt && (
                <p className="mt-8 border-t border-border pt-4 text-sm text-muted-foreground">
                  Last updated {new Date(policies.updatedAt).toLocaleDateString("en-US", { timeZone: "America/New_York", year: "numeric", month: "long", day: "numeric" })}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
