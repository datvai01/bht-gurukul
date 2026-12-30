import { useMemo, useState } from "react";
import { Loader2, Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import type { CampaignMember } from "@/lib/adminApi";

const SHOWN = 100; // more than this is quicker to find by searching

type Props = { members: CampaignMember[] | null; selected: Set<number>; onChange: (selected: Set<number>) => void };

export function MemberPicker({ members, selected, onChange }: Props) {
  const [search, setSearch] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const found = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return (members ?? []).filter(member => {
      const text = `${member.name} ${member.email ?? ""} ${member.memberCode ?? ""}`.toLowerCase();
      return words.every(word => text.includes(word)) && (!onlySelected || selected.has(member.id));
    });
  }, [members, search, onlySelected, selected]);

  if (!members) return <Loader2 className="h-5 w-5 animate-spin text-primary" />;

  function toggle(ids: number[], on: boolean) {
    const next = new Set(selected);
    for (const id of ids) if (on) next.add(id); else next.delete(id);
    onChange(next);
  }
  const allFound = found.length > 0 && found.every(member => selected.has(member.id));

  return (
    <div className="rounded-xl border border-border">
      <div className="space-y-3 border-b border-border p-3">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search by name, email or member ID" aria-label="Search members" className="pl-9" />
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
          <span className="font-semibold text-secondary" data-testid="selected-count">{selected.size.toLocaleString("en-US")} selected</span>
          {found.length > 0 && (
            <button type="button" onClick={() => toggle(found.map(member => member.id), !allFound)} className="font-medium text-[#c2410c] hover:underline">
              {allFound ? "Clear" : "Select"} all {found.length.toLocaleString("en-US")} shown
            </button>
          )}
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={onlySelected} onChange={event => setOnlySelected(event.target.checked)} className="accent-[#c2410c]" /> Show only selected
          </label>
        </div>
      </div>
      <ul className="max-h-72 overflow-y-auto">
        {found.slice(0, SHOWN).map(member => (
          <li key={member.id}>
            <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-gray-50">
              <input type="checkbox" checked={selected.has(member.id)} onChange={event => toggle([member.id], event.target.checked)} className="h-4 w-4 shrink-0 accent-[#c2410c]" />
              <span className="min-w-0 break-words">
                <span className="font-medium text-secondary">{member.name}</span>{" "}
                <span className={member.email ? "break-all text-muted-foreground" : "text-amber-800"}>{member.email ?? "No valid email, cannot be invited"}</span>
              </span>
            </label>
          </li>
        ))}
        {!found.length && <li className="p-4 text-sm text-muted-foreground">No members found.</li>}
        {found.length > SHOWN && <li className="p-3 text-sm text-muted-foreground">And {(found.length - SHOWN).toLocaleString("en-US")} more. Search to find a member.</li>}
      </ul>
    </div>
  );
}
