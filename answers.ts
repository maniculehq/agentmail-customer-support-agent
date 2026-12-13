import { readFileSync } from "node:fs";
import { z } from "zod";

// Only publish answers safe for every customer.
const [, question, text] = z
  .tuple([z.literal("# Report export"), z.string().startsWith("## "), z.string().min(1)])
  .parse(
    readFileSync(new URL("./docs/export.md", import.meta.url), "utf8")
      .trim()
      .split(/\r?\n\r?\n/),
  );
const helpCenter = [
  { question: question.slice(3).toLowerCase(), answer: text, source: "docs/export.md" },
];

const resolvedTickets = [
  {
    question: "why is my export empty?",
    answer: "Clear the date filter and export again. A CSV includes only visible rows.",
    source: "Resolved ticket #42 · Filtered exports",
  },
];

export function answer(subject: string, body: string) {
  const topic = subject
    .trim()
    .replace(/^(re:\s*)+/i, "")
    .toLowerCase();
  if (topic !== "report export") return;
  return [...helpCenter, ...resolvedTickets].find(
    (entry) => entry.question === body.trim().toLowerCase(),
  );
}
