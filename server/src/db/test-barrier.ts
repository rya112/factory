// Test isolation barrier (spec RNF6; plan 001, RQ-9). Runs inside production code, before any
// connection is opened: in NODE_ENV=test, only temporary databases named factory_test_* are
// accepted, so no test path can reach real data.

export const TEST_DB_PREFIX = 'factory_test_';

export class TestBarrierError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TestBarrierError';
  }
}

export function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
}

export function assertDatabaseAllowed(url: string, nodeEnv: string | undefined = process.env.NODE_ENV): void {
  if (nodeEnv !== 'test') return;
  let name: string;
  try {
    name = databaseName(url);
  } catch {
    throw new TestBarrierError('test barrier: DATABASE_URL is not a valid URL');
  }
  if (!name.startsWith(TEST_DB_PREFIX)) {
    throw new TestBarrierError(`test barrier: in NODE_ENV=test only databases named ${TEST_DB_PREFIX}* are allowed (got "${name}")`);
  }
}
