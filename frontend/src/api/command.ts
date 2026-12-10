export function isCommandArray(cmd: unknown): cmd is string[] {
  return Array.isArray(cmd) && cmd.every((arg) => typeof arg === 'string');
}

export function formatInvalidCommand(cmd: unknown, label: string): string {
  return `${label} (${JSON.stringify(cmd) ?? '—'})`;
}

export function formatCommand(cmd: unknown, invalidLabel: string, maxArgs?: number): string {
  if (!isCommandArray(cmd)) return formatInvalidCommand(cmd, invalidLabel);
  if (maxArgs !== undefined && cmd.length > maxArgs) {
    return cmd.slice(0, maxArgs).join(' ') + '…';
  }
  return cmd.join(' ');
}
