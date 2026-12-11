/**
 * PlayFab → PurrNet Backend migration (tools/playfab-import/README.md).
 *
 *   node tools/playfab-import/main.ts export   --mapping mapping.json --out migration/
 *   node tools/playfab-import/main.ts plan     --mapping mapping.json --out migration/ [--check]
 *   node tools/playfab-import/main.ts import   --mapping mapping.json --out migration/ [--apply-matched]
 *   node tools/playfab-import/main.ts mappings --mapping mapping.json --out migration/
 *
 * Secrets come from the environment only, never from a flag or the mapping: PLAYFAB_SECRET_KEY (export) and
 * PURR_SECRET_KEY (plan --check, import, mappings). Every step can be stopped and run again.
 */
import { readFile } from "node:fs/promises";
import { createPlayFabClient } from "./playfab.ts";
import { backendClient, exportPlayers, importBundles, parseMapping, planBundles, refreshMappings } from "./steps.ts";

const USAGE = "usage: main.ts export|plan|import|mappings --mapping <file> --out <dir> [--check] [--apply-matched] [--limit <n>] [--concurrency <n>]";

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i];
    if (!name.startsWith("--")) throw new Error(`unexpected "${name}"\n${USAGE}`);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(name.slice(2), next);
      i++;
    } else flags.set(name.slice(2), true);
  }
  const known = new Set(["mapping", "out", "check", "apply-matched", "limit", "concurrency"]);
  for (const name of flags.keys()) if (!known.has(name)) throw new Error(`unknown flag --${name}\n${USAGE}`);
  const mappingFile = flags.get("mapping");
  const out = flags.get("out");
  if (typeof mappingFile !== "string" || typeof out !== "string") throw new Error(USAGE);
  const limitFlag = flags.get("limit");
  const limit = typeof limitFlag === "string" ? Number(limitFlag) : undefined;
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) throw new Error("--limit takes a whole number");
  const mapping = parseMapping(JSON.parse(await readFile(mappingFile, "utf8")));
  const log = (line: string) => console.log(line);
  const backend = () => backendClient(mapping, process.env.PURR_SECRET_KEY ?? "");

  switch (command) {
    case "export": {
      const client = createPlayFabClient({ titleId: mapping.playfab.titleId, secretKey: process.env.PLAYFAB_SECRET_KEY ?? "", baseUrl: mapping.playfab.baseUrl });
      const concurrencyFlag = flags.get("concurrency");
      await exportPlayers(client, mapping, out, log, { limit, concurrency: typeof concurrencyFlag === "string" ? Number(concurrencyFlag) : undefined });
      return;
    }
    case "plan":
      await planBundles(mapping, out, log, flags.get("check") === true ? { backend: backend() } : {});
      return;
    case "import":
      await importBundles(mapping, out, backend(), log, { applyMatched: flags.get("apply-matched") === true, limit });
      return;
    case "mappings":
      await refreshMappings(out, backend(), log);
      return;
    default:
      throw new Error(USAGE);
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
