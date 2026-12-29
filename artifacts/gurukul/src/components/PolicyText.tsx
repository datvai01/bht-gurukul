/**
 * Shows the policy text: "# " starts a heading, "- " a bullet, anything else is a paragraph.
 * Everything is rendered as plain text, so nothing typed in Settings can run as HTML.
 */
type Block =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] };

function parse(text: string): Block[] {
  const blocks: Block[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const bullet = line.match(/^[-*•]\s+(.+)$/);
    const heading = line.match(/^#+\s+(.+)$/);
    const last = blocks.at(-1);
    if (bullet) {
      if (last?.kind === "list") last.items.push(bullet[1]);
      else blocks.push({ kind: "list", items: [bullet[1]] });
    } else if (heading) {
      blocks.push({ kind: "heading", text: heading[1] });
    } else {
      blocks.push({ kind: "paragraph", text: line });
    }
  }
  return blocks;
}

export function PolicyText({ text }: { text: string }) {
  return (
    <div className="space-y-3 leading-relaxed text-foreground break-words">
      {parse(text).map((block, index) => {
        if (block.kind === "heading") return <h2 key={index} className="pt-4 text-xl font-bold first:pt-0">{block.text}</h2>;
        if (block.kind === "paragraph") return <p key={index}>{block.text}</p>;
        return (
          <ul key={index} className="list-disc space-y-1.5 pl-5 marker:text-primary">
            {block.items.map((item, itemIndex) => <li key={itemIndex}>{item}</li>)}
          </ul>
        );
      })}
    </div>
  );
}
