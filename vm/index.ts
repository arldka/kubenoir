// Rebuild scenarios/index.json of the local registry from the cases built into it. No SDK, no
// toolchain: CI runs it after merging the cases built on separate runners.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const REGISTRY = join(ROOT, "frontend/static/registry");
const CASES = join(REGISTRY, "scenarios");

/** scenarios/index.json: every case built into the registry, for the case list. */
export function writeIndex(): void {
  const index = readdirSync(CASES, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(CASES, d.name, "case.json")))
    .map((d) => JSON.parse(readFileSync(join(CASES, d.name, "scenario.json"), "utf8")) as {
      id: string; title?: string; objective?: string; briefing?: string; chapter?: number;
    })
    .filter((s) => s.briefing !== undefined) // without a briefing: a test fixture, not a case
    .map((s) => ({ id: s.id, title: s.title, objective: s.objective, ...(s.chapter === undefined ? {} : { chapter: s.chapter }) }));
  writeFileSync(join(CASES, "index.json"), JSON.stringify(index, null, "\t") + "\n");
}

if (import.meta.url === `file://${process.argv[1]}`) writeIndex();
