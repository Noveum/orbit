import { redactDatabaseLogs } from '@/lib/database-log-redaction.ts';
import { assertProductionStartupAuthenticationConfigured } from '@/lib/env';

redactDatabaseLogs();
assertProductionStartupAuthenticationConfigured();

await import(new URL('./server.js', import.meta.url).href);
