/** The policies parents agree to when registering, edited by administrators in Settings → Policies. */
export type Policies = { text: string; updatedAt: string | null };

export const POLICIES_KEY = "gurukul_policies";
export const POLICIES_URL = `${import.meta.env.BASE_URL.replace(/\/$/, "")}/policies`;

export async function fetchPolicies(): Promise<Policies> {
  const response = await fetch(`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/settings/policies`);
  if (!response.ok) throw new Error("The policies could not be loaded.");
  return response.json() as Promise<Policies>;
}
