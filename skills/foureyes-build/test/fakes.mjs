// fakes.mjs — fake `claude`, `codex` and a `git` wrapper for the foureyes-build suites. No real model is called.
//
//   const { env, calls } = makeFakes(dir, handlersModule)
//
// writes executables into <dir>/bin; env is process.env with that folder first on PATH. The handlers module
// (a path or file URL) exports claude(call), codex(call) and, optionally, git(call). call is
// { name, argv, stdin, cwd, n } where n counts the earlier calls to the same command. A handler returns
//   { out, exit?, delayMs?, writes?: [{ path, content|null }], after?: 'kill-parent' }
// writes are relative to the call's cwd (content null deletes); 'kill-parent' SIGKILLs the process that
// started the command, after the writes. For claude with `--output-format json`, out (a string or an object,
// which is stringified) becomes the `result` of a one-record envelope; `--resume <id>` keeps that id.
// A git handler that returns nothing lets the real git run. calls() lists every call so far.
import { chmodSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, delimiter, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

export function makeFakes(dir, handlersModule) {
  const handlers = String(handlersModule).startsWith('file:') ? String(handlersModule) : pathToFileURL(resolve(handlersModule)).href;
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const realGit = (spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout ?? '').trim();
  const wantsGit = /export\s+(async\s+)?(function\s+git\b|const\s+git\b)/.test(readFileSync(fileURLToPath(handlers), 'utf8'));
  const script = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  const run = (name) => `FAKES_DIR='${dir}' FAKES_HANDLERS='${handlers}' FAKES_REAL_GIT='${realGit}' exec '${process.execPath}' '${SELF}' --run ${name} "$@"`;
  script('claude', run('claude'));
  script('codex', run('codex'));
  script('git', wantsGit ? run('git') : `exec '${realGit}' "$@"`);
  return {
    // CLAUDE_CONFIG_DIR: a folder with no settings, so the user's own PreToolUse hooks never run in a test.
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKES_DIR: dir, CLAUDE_CONFIG_DIR: join(dir, 'no-claude-config') },
    calls: () => (existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

async function main(name) {
  const dir = process.env.FAKES_DIR;
  const argv = process.argv.slice(4);
  const stdin = name === 'git' ? '' : readFileSync(0, 'utf8');
  const log = join(dir, 'calls.jsonl');
  const n = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l && JSON.parse(l).name === name).length : 0;
  const call = { name, argv, stdin, cwd: process.cwd(), n };
  appendFileSync(log, `${JSON.stringify(call)}\n`);
  const mod = await import(process.env.FAKES_HANDLERS);
  const r = (await mod[name]?.(call)) ?? null;
  if (!r) {
    if (name !== 'git') process.exit(0);
    process.exit(spawnSync(process.env.FAKES_REAL_GIT, argv, { stdio: 'inherit' }).status ?? 1);
  }
  if (r.delayMs) await new Promise((d) => setTimeout(d, r.delayMs));
  for (const w of r.writes ?? []) {
    const p = resolve(call.cwd, w.path);
    if (w.content === null) rmSync(p, { force: true });
    else { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, w.content); }
  }
  if (r.after === 'kill-parent') process.kill(process.ppid, 'SIGKILL');
  let out = r.out ?? '';
  if (name === 'claude' && argv[argv.indexOf('--output-format') + 1] === 'json') {
    const resume = argv.indexOf('--resume');
    out = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: typeof out === 'string' ? out : JSON.stringify(out), session_id: resume >= 0 ? argv[resume + 1] : `fake-session-${n}` });
  }
  process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out));
  process.exit(r.exit ?? 0);
}

if (process.argv[2] === '--run') await main(process.argv[3]);
