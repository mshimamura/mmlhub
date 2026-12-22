/**
 * Isolated child-process runner for compile jobs (docs/06 §2, ADR-0003).
 *
 * Prototype-level isolation: separate process per tool invocation, job
 * temp directory as cwd, minimal environment, wall-clock timeout with
 * process-group kill, stdout/stderr caps, and prlimit CPU/memory/file-size
 * limits when available. Network isolation and non-root execution are
 * deployment concerns (container: --network none, non-root user) and are
 * NOT claimed here; see backends/mucomdotnet/README.md.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

export interface RunResult {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  /** Cap for captured stdout/stderr each (bytes). */
  maxCaptureBytes?: number;
  cpuSeconds?: number;
  memoryBytes?: number;
  fileSizeBytes?: number;
  env?: Record<string, string>;
}

const PRLIMIT = "/usr/bin/prlimit";

export function runIsolated(command: string, args: string[], opts: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const cap = opts.maxCaptureBytes ?? 1024 * 1024;
  let cmd = command;
  let cmdArgs = args;
  if (existsSync(PRLIMIT)) {
    const limits: string[] = [];
    if (opts.cpuSeconds) limits.push(`--cpu=${opts.cpuSeconds}`);
    if (opts.memoryBytes) limits.push(`--as=${opts.memoryBytes}`);
    if (opts.fileSizeBytes) limits.push(`--fsize=${opts.fileSizeBytes}`);
    if (limits.length > 0) {
      cmd = PRLIMIT;
      cmdArgs = [...limits, "--", command, ...args];
    }
  }
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, {
      cwd: opts.cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: opts.cwd,
        LANG: "C.UTF-8",
        DOTNET_CLI_TELEMETRY_OPTOUT: "1",
        DOTNET_NOLOGO: "1",
        // net6.0-targeted mucomDotNET tools on a .NET 8 runtime.
        DOTNET_ROLL_FORWARD: "LatestMajor",
        ...(opts.env ?? {}),
      },
      detached: true, // own process group so timeout kills grandchildren
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid!, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    }, opts.timeoutMs);
    child.stdout.on("data", (d: Buffer) => { if (stdout.length < cap) stdout += d.toString("utf8", 0, cap - stdout.length); });
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < cap) stderr += d.toString("utf8", 0, cap - stderr.length); });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: null, timedOut, stdout, stderr: stderr + String(err), durationMs: Date.now() - started });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, timedOut, stdout, stderr, durationMs: Date.now() - started });
    });
  });
}
