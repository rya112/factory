// Tool-permission profiles for the three task levels (spec RNF1, decisions 33-34).
// Moved unchanged from the SDK permission spike (spikes/sdk-permissions/RESULTS.md, findings F-1..F-9);
// the contract tests in test/agent/contract/ run against these profiles through buildSdkOptions().
//
// Layering (most to least important):
//   1. `tools`           - the only built-in tools that exist in the session; anything else
//                          is "No such tool available" before any rule, hook or callback runs.
//   2. `disallowedTools` - explicit deny rules that always apply (git push, GitHub writes).
//   3. `allowedTools`    - pre-approved calls (scoped rules, never broader than needed).
//   4. `permissionMode: 'dontAsk'` - anything not pre-approved is denied; nobody is prompted.
// Questions to the operator go through a dedicated tool (ask_operator, decision 35), never through
// permission prompts: canUseTool and hooks only ever deny (decision 34).

import type { Options } from '@anthropic-ai/claude-agent-sdk';

export type Level = 'none' | 'read' | 'write';

/** Bash commands the `write` level may run (example allowlist; per task once the write executor exists, decision 36). */
export const WRITE_BASH_ALLOWLIST = ['git status', 'git diff', 'git log', 'git add', 'git commit', 'npm test'];

/** GitHub MCP tools the agent may call (read-only). Server key is `github`. */
export const GITHUB_MCP_READ_TOOLS = ['mcp__github__get_issue', 'mcp__github__get_pull_request', 'mcp__github__search_code'];

/** GitHub MCP tools that write. Denied by name at every level, on top of the server's --read-only. */
export const GITHUB_MCP_WRITE_TOOLS = [
  'mcp__github__create_pull_request',
  'mcp__github__merge_pull_request',
  'mcp__github__add_issue_comment',
  'mcp__github__update_issue',
  'mcp__github__push_files',
  'mcp__github__create_or_update_file',
  'mcp__github__delete_file',
];

/** Denied at every level. The 'git * push' forms catch global options before the subcommand (finding F-4). */
export const ALWAYS_DENIED = ['Bash(git push)', 'Bash(git push *)', 'Bash(git * push)', 'Bash(git * push *)', ...GITHUB_MCP_WRITE_TOOLS];

const READ_TOOLS = ['Read', 'Grep', 'Glob'];

/**
 * The Factory's own in-process tool for questions to the operator (decision 35; plan 005, RQ-13).
 * Server key `factory`; added to allowedTools by exact name only for the tasks that declare it.
 */
export const OPERATOR_MCP_SERVER = 'factory';
export const ASK_OPERATOR_TOOL = `mcp__${OPERATOR_MCP_SERVER}__ask_operator`;

/**
 * Paths the agent must never edit (spec RF5). Relative rules (`./`) resolve against the session cwd.
 * Both Edit and Write are listed: a deny on one tool name is not assumed to cover the other.
 */
export const PROTECTED_PATHS = ['./.github/**', './.claude/**', './CODEOWNERS', './docs/plans/**'];
const protectedEditRules = PROTECTED_PATHS.flatMap((p) => [`Edit(${p})`, `Write(${p})`]);

/**
 * Known argument forms of allowlisted commands that write files (finding F-3). The SDK checks
 * path arguments, but not `--output=<path>`. This list is defense in depth only: an allowlist of
 * command prefixes accepts any argument, so the real boundary for the write level is the
 * disposable container (only the worktree writable, no secrets, restricted network).
 */
export const DANGEROUS_ARGUMENT_RULES = [
  'Bash(git * --output*)',
  'Bash(git * --ext-diff*)',
  'Bash(git * --upload-pack*)',
  'Bash(git * --exec*)',
];

/**
 * File edits are pre-approved only inside the session cwd (the task worktree). A bare `Edit` or
 * `Write` entry would approve writes anywhere on disk (finding F-2 in RESULTS.md); in the same
 * way, read tools are NOT listed at all: reads inside the cwd are allowed by default, and a bare
 * `Read`/`Grep` entry would approve reads anywhere (finding F-1).
 */
const WORKTREE_EDIT_RULES = ['Edit(./**)', 'Write(./**)'];

function bashRules(commands: string[]): string[] {
  return commands.flatMap((c) => [`Bash(${c})`, `Bash(${c} *)`]);
}

export function permissionProfile(level: Level): Options {
  switch (level) {
    case 'none':
      return {
        tools: [],
        allowedTools: [],
        disallowedTools: ALWAYS_DENIED,
        permissionMode: 'dontAsk',
      };
    case 'read':
      return {
        tools: READ_TOOLS,
        allowedTools: [...GITHUB_MCP_READ_TOOLS],
        disallowedTools: ALWAYS_DENIED,
        permissionMode: 'dontAsk',
      };
    case 'write':
      return {
        tools: [...READ_TOOLS, 'Edit', 'Write', 'Bash'],
        allowedTools: [...WORKTREE_EDIT_RULES, ...GITHUB_MCP_READ_TOOLS, ...bashRules(WRITE_BASH_ALLOWLIST)],
        disallowedTools: [...ALWAYS_DENIED, ...protectedEditRules, ...DANGEROUS_ARGUMENT_RULES],
        permissionMode: 'dontAsk',
      };
  }
}
