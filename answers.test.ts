import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { answer, helpCenter } from "./answers";

test("adding a nested Markdown article supports an unseen topic and a paraphrase without code changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "help-"));
  try {
    mkdirSync(join(dir, "audio"));
    const question = "Could you please show me how to adjust my playback speed?";
    expect(answer("Podcast", question, helpCenter(dir))).toBeUndefined();
    writeFileSync(
      join(dir, "audio", "player.md"),
      "# Audio\n\n## How do I change playback speed?\n\nOpen the player and tap Speed.",
    );
    expect(answer("Podcast", question, helpCenter(dir))?.answer).toBe(
      "Open the player and tap Speed.",
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("conflicting published answers require review", () => {
  const entries = helpCenter();
  const match = answer("Settings", "Enable email notifications", entries);
  expect(match).toBeDefined();
  expect(
    answer("Settings", "Enable email notifications", [
      ...entries,
      {
        question: "Turn on email notifications",
        answer: "Different",
        topic: "",
        aliases: [],
        source: "second",
      },
    ]),
  ).toBeUndefined();
});
