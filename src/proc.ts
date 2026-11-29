export interface KillableProc {
  readonly pid: number;
  kill: (signal?: number | NodeJS.Signals) => void;
}

export interface DrainableProc extends KillableProc {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly signalCode: string | number | null;
}

export function killProcessGroup(child: KillableProc, signal: NodeJS.Signals): void {
  if (Number.isSafeInteger(child.pid) && child.pid > 1) {
    for (const target of [-child.pid, child.pid]) {
      try {
        process.kill(target, signal);
        return;
      } catch {
        // Group or process already exited; fall through.
      }
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

export async function drainProcess(
  run: DrainableProc,
  seconds: number,
  activeProcs?: Set<KillableProc>,
): Promise<{ readonly said: string; readonly code: number; readonly signalled: boolean }> {
  activeProcs?.add(run);
  let timedOut = false;
  const timer =
    seconds > 0 && Number.isFinite(seconds)
      ? setTimeout(() => {
          timedOut = true;
          killProcessGroup(run, "SIGKILL");
        }, seconds * 1000)
      : null;
  try {
    const drain = Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]).then(
      (parts) => parts.join(""),
    );
    const code = await run.exited;
    try {
      process.kill(-run.pid, "SIGKILL");
    } catch {
      // ESRCH: the suite left no process in its group to hold the pipes open.
    }
    const said = await Promise.race([drain, Bun.sleep(200).then(() => "")]);
    return { said, code, signalled: timedOut || run.signalCode != null };
  } finally {
    if (timer !== null) clearTimeout(timer);
    activeProcs?.delete(run);
  }
}
