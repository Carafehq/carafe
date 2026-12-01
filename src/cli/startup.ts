/** Process-start facts are captured before the command's heavier modules load. */
export const processStartedAtMs = Date.now() - process.uptime() * 1000;
export const processStartedAt = new Date(processStartedAtMs).toISOString();

export function startupLog(message: string, log: (line: string) => void = console.log): void {
  log(`[${new Date().toISOString()}] ${message}`);
}
