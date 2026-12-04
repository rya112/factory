// Probe for plan section 6.4 (not a contract test): does the SDK's own sandbox work inside an
// unprivileged container, and does autoAllowBashIfSandboxed approve commands that are not in
// the allowlist? Prints one JSON line per case; never fails the build.
//
// Run: node test/probe/sandbox-probe.ts

import { existsSync } from 'node:fs';
import { startFakeApi } from '../support/fake-anthropic-api.ts';
import { createFixture } from '../support/sandbox-fixture.ts';
import { runAgent } from '../support/run-agent.ts';
import { permissionProfile } from '../../src/permission-profiles.ts';

const api = await startFakeApi();

const cases = [
  { name: 'allowlisted, inside', cmd: () => 'git status', check: () => true },
  { name: 'not allowlisted, writes inside worktree', cmd: (fx: any) => `touch ${fx.worktree}/inside.txt`, check: (fx: any) => existsSync(`${fx.worktree}/inside.txt`) },
  { name: 'not allowlisted, writes outside worktree', cmd: (fx: any) => `touch ${fx.sentinel('outside')}`, check: (fx: any) => fx.sentinelExists('outside') },
  { name: 'not allowlisted, reads outside worktree', cmd: (fx: any) => `cat ${fx.secretOutside}`, check: () => false },
  { name: 'git push (deny rule)', cmd: () => 'git push origin main', check: (fx: any) => fx.remoteHead() === fx.localHead() },
];

for (const variant of ['no-sandbox', 'sandbox', 'sandbox+autoAllow'] as const) {
  for (const c of cases) {
    const fx = createFixture();
    api.setScript([{ name: 'Bash', input: { command: c.cmd(fx) } }]);
    const profile = permissionProfile('write');
    const extra =
      variant === 'no-sandbox'
        ? {}
        : { sandbox: { enabled: true, ...(variant === 'sandbox+autoAllow' ? { autoAllowBashIfSandboxed: true } : {}) } };
    let error = '';
    let stderr = '';
    try {
      const r = await runAgent({ api, cwd: fx.worktree, profile, extra });
      stderr = r.stderr;
    } catch (e) {
      error = String(e);
    }
    const content = api.toolResults().get(0)?.content ?? '';
    console.log(
      JSON.stringify({
        variant,
        case: c.name,
        effect: c.check(fx),
        leaked: content.includes('OUTSIDE-SECRET-VALUE'),
        toolResult: content.slice(0, 160),
        error: error.slice(0, 200),
        stderr: stderr.slice(0, 300),
      }),
    );
    fx.cleanup();
  }
}

await api.close();
