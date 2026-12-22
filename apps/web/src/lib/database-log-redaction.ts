import { databaseLogFields } from '@orbit/shared/utils';

export function redactDatabaseLogs(target: Pick<Console, 'error' | 'warn'> = console): void {
  for (const level of ['error', 'warn'] as const) {
    const write = target[level].bind(target);
    target[level] = (...values: unknown[]) =>
      write(...values.map((value) => databaseLogFields(value) ?? value));
  }
}
