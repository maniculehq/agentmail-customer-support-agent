// Only publish answers that are safe for every customer.
const helpCenter = [
  {
    question: "how do i export a report?",
    answer: "Open Reports, choose the report, then select Export → CSV.",
    source: "Help center · Exporting reports",
  },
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
