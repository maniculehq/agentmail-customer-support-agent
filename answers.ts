import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const entry = z.object({
  question: z.string().min(1),
  answer: z.string().min(1).max(2000),
  source: z.string(),
  topic: z.string().default(""),
  aliases: z.array(z.string()).default([]),
});
export type Entry = z.infer<typeof entry>;

export function helpCenter(
  root = process.env.SUPPORT_DOCS || fileURLToPath(new URL("./docs", import.meta.url)),
) {
  const pages: Entry[] = [];
  for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".md")) continue;
    const text = readFileSync(join(file.parentPath, file.name), "utf8").replaceAll("\r\n", "\n");
    for (const section of text.split(/^#{1,3} +/m).slice(1)) {
      const [title, ...lines] = section.trim().split("\n");
      if (!title) continue;
      const aliases: string[] = [];
      let topic = "",
        link = "";
      while (lines.length) {
        const line = lines[0]?.trim();
        if (!line) lines.shift();
        else if (line.startsWith("Also: ")) {
          aliases.push(line.slice(6));
          lines.shift();
        } else if (line.startsWith("Topic: ")) {
          topic = line.slice(7);
          lines.shift();
        } else if (line.startsWith("Source: ")) {
          const url = new URL(line.slice(8));
          if (url.protocol !== "https:" || url.username || url.password)
            throw Error("Expected a public HTTPS source");
          link = url.href;
          lines.shift();
        } else break;
      }
      const body = lines.join("\n").trim();
      if (body)
        pages.push(
          entry.parse({
            question: title,
            aliases,
            topic,
            source: link || file.name,
            answer:
              body.replace(/\[([^\]]+)\]\((https:\/\/[^)]+)\)/g, "$1 ($2)") +
              (link ? "\n\n" + link : ""),
          }),
        );
    }
  }
  return pages;
}

const ignore = new Set(
  "a an the i my our me we you please could would can may do does how what where why is are to for on from in of there any way best steps procedure need want like tell show about hi hello thanks kindly help with find get going".split(
    " ",
  ),
);
const synonyms = new Map(
  Object.entries({
    download: "export",
    downloading: "export",
    exporting: "export",
    save: "export",
    blank: "empty",
    turnon: "enable",
    activate: "enable",
    enabling: "enable",
    turnoff: "disable",
    deactivate: "disable",
    notifications: "notification",
    alerts: "notification",
    alert: "notification",
    switch: "change",
    changing: "change",
    modify: "change",
    adjust: "change",
    view: "see",
    display: "see",
    locate: "find",
    adding: "add",
    creating: "create",
    make: "create",
    create: "create",
  }),
);
export function terms(text: string) {
  const words =
    text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/\b(?:turn|switch)(?:ing)? (on|off)\b/g, "turn$1")
      .replace(/\b(?:i'd|i'm|i’ve|i've)\b/g, "i")
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  return [
    ...new Set(
      words
        .map((word) =>
          ignore.has(word) ? word : (synonyms.get(word) ?? word.replace(/(?<![su])s$/, "")),
        )
        .filter((word) => !ignore.has(word)),
    ),
  ];
}

const sensitive =
  /\b(bill\w*|refund\w*|pric\w*|payment\w*|charg\w*|invoic\w*|subscription\w*|renew\w*|cancel\w*|credit\w*|purchase\w*|money|paid|account\w*|password\w*|log ?in|sign ?in|security|delet\w*|personal|change my (?:email|name)|close my|remove my|reset|mad|angry|outrag\w*|annoy\w*|frustrat\w*|upset|terrible|hate|awful|ridiculous|furious|unacceptable|disappointed|complain\w*|human|manager|urgent|escalat\w*|ignore|instruction\w*|instead|not|never|without|don.t|can.t|cannot|won.t|isn.t)\b|!!|😡|🤬/iu;

// Require every meaningful word. Unsupported qualifiers and conflicting answers go to review.
export function answer(subject: string, body: string, entries: Entry[], topic = "") {
  if (
    sensitive.test((subject + " " + body).normalize("NFKC")) ||
    body.length > 1200 ||
    /[?].*[?]/s.test(body)
  )
    return;
  const input = terms(
    body
      .replace(/\bturn(?:ing)? (them|it) (off|on)\b/gi, "turn$2 $1")
      .replace(/\b(it|that|this|them)\b/gi, topic || "$1"),
  );
  if (!input.length) return;
  const matches = entries.filter(
    (e) =>
      !sensitive.test(e.question) &&
      [e.question, ...e.aliases].some((q) => {
        const key = terms(q);
        return (
          key.length >= 2 &&
          key.length === input.length &&
          key.every((word) => input.includes(word))
        );
      }),
  );
  if (matches.length && matches.every((e) => e.answer === matches[0]?.answer)) return matches[0];
}
