/**
 * Compile worker process (Phase 5 S1): executes DB-queue jobs
 * (draft compile / publish / WAV render) without serving HTTP.
 * Pair with an app-role server (MML_ROLE=app node apps/api/src/server.ts)
 * sharing the same MML_DATA_DIR / MML_DB_PATH / MML_BLOB_DIR.
 *
 * Usage: node scripts/worker.ts
 * Role: MML_ROLE defaults to "worker" here; "all" is accepted (still
 * no HTTP listener in this entry point), "app" is rejected.
 * SIGTERM/SIGINT stop claiming new jobs and wait for the running
 * job to finish; queued jobs remain for the next worker.
 * Migrations must be applied first: node scripts/migrate.ts
 */
import { loadConfig } from "../apps/api/src/config.ts";
import { runWorkerProcess } from "../apps/api/src/phase4.ts";

try {
  const config = loadConfig({
    ...process.env,
    MML_ROLE: process.env.MML_ROLE ?? "worker",
  });
  await runWorkerProcess(config);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  console.error(
    "Hint: run `node scripts/migrate.ts` to apply migrations first.",
  );
  process.exit(1);
}
