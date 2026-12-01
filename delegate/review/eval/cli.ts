import { pullCache, pushCache, replayKey } from "./cache";
import type { CacheLayout } from "./cache";

const parseFlags = (args: string[]): Record<string, string | boolean> => {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return flags;
};

const flag = (flags: Record<string, string | boolean>, key: string): string | undefined => {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
};

const usage = () => {
  console.error(
    [
      "Usage:",
      "  review:eval cache key",
      "  review:eval cache pull|push --suite <name> --key <replay-key> --out <dir> [--layout flat|runs]",
    ].join("\n"),
  );
  process.exit(1);
};

const main = async () => {
  const argv = process.argv.slice(2);
  if (argv[0] !== "cache") usage();
  const subcommand = argv[1];
  if (subcommand === "key") {
    console.log(replayKey(process.cwd()));
    return;
  }
  if (subcommand !== "pull" && subcommand !== "push") usage();
  const flags = parseFlags(argv.slice(2));
  const suite = flag(flags, "suite");
  const key = flag(flags, "key");
  const dir = flag(flags, "out");
  const layout = flag(flags, "layout") ?? "flat";
  if (!suite || !key || !dir) { console.error("--suite, --key and --out are required"); process.exit(1); }
  if (layout !== "flat" && layout !== "runs") { console.error("--layout must be flat or runs"); process.exit(1); }
  const opts = { suite, key, dir, layout: layout as CacheLayout };
  if (subcommand === "pull") {
    const pulled = await pullCache(opts);
    console.error(`Pulled ${pulled.length} cached result(s) for ${suite} at replay key ${key}`);
  } else {
    const s = await pushCache(opts);
    console.error(
      `Pushed ${s.pushed.length} result(s) for ${suite} at replay key ${key} ` +
        `(skipped ${s.skippedPulled.length} pulled, ${s.skippedErrored.length} errored, ${s.skippedExisting.length} already cached)`,
    );
  }
};

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
