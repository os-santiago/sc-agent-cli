export function flushSummary(fd: number, summary: RunSummary): void {
  const line = serializeTelemetry(summary);
  writeAll(fd, Buffer.from(line, 'utf-8'));
}
