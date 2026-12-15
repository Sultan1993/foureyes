// build-tidy.test.mjs — the history rewrite against real git, each test in its own temporary repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as tidy from './build-tidy.mjs';

const { DIFF_ARGS, tidyBase, parsePieces, okPlan, ownedPieces, patchFor, buildHistory, checkHistory } = tidy;

// A repository with one ctx-shaped handle: git(args, extra) as ctx.git, runDir inside .git.
function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fe-tidy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
  const git = (args, extra = {}) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8', env: { ...env, GIT_LITERAL_PATHSPECS: '1', ...extra } });
    return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
  };
  const ok = (args) => { const r = git(args); assert.equal(r.code, 0, `git ${args.join(' ')}: ${r.err}`); return r.out.trim(); };
  ok(['init', '-q', '-b', 'main']);
  ok(['config', 'user.name', 'T']);
  ok(['config', 'user.email', 't@example.com']);
  const runDir = join(dir, '.git', 'run');
  mkdirSync(runDir);
  return {
    dir, ok, ctx: { git, runDir },
    write: (p, content) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); },
    commit: (msg) => { ok(['add', '-A']); ok(['commit', '-q', '--allow-empty', '-m', msg]); return ok(['rev-parse', 'HEAD']); },
    blob: (sha, p) => git(['cat-file', '-p', `${sha}:${p}`]).out,
    parse: (base, head, exclude) => parsePieces(git([...DIFF_ARGS, base, head]).out, exclude),
  };
}

// n identical 8-line blocks: every hunk's context repeats 8 lines further on
const BLOCK = ['{', ' one', ' two', ' three', ' four', ' five', ' six', '}'];
const blocks = (n) => Array.from({ length: n }, () => BLOCK).flat();
const NEWS = Array.from({ length: 8 }, (_, i) => `new ${i + 1}`);
const edit = (lines, block, word) => lines.map((l, i) => (i === block * 8 + 3 ? ` ${word}` : l));
const text = (lines) => `${lines.join('\n')}\n`;

test('the module exports the contract names and the pinned diff arguments', () => {
  assert.deepEqual(Object.keys(tidy).sort(), ['DIFF_ARGS', 'buildHistory', 'checkHistory', 'okPlan', 'ownedPieces', 'parsePieces', 'patchFor', 'tidyBase']);
  assert.deepEqual(DIFF_ARGS, ['-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', 'diff', '--no-renames', '--binary',
    '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--src-prefix=a/', '--dst-prefix=b/', '-U3']);
});

test('parsePieces numbers hunks in diff order, gives a file without a text hunk one piece and leaves out excluded paths', (t) => {
  const r = makeRepo(t);
  r.write('blocks.txt', text(blocks(6)));
  r.write('mode.sh', 'echo\n');
  r.write('docs/spec.md', 'old\n');
  const base = r.commit('base');
  r.write('blocks.txt', text([...NEWS, ...edit(blocks(6), 4, 'THREE')]));
  chmodSync(join(r.dir, 'mode.sh'), 0o755);
  r.write('docs/spec.md', 'new\n');
  r.write('bin.dat', Buffer.from([0, 1, 2, 0, 255]));
  r.write('empty.txt', '');
  r.write('q\tt.txt', 'quoted\n');
  r.write('sp ace.txt', 'spaced\n');
  const raw = r.commit('raw');

  const { files, pieces } = r.parse(base, raw, ['docs/spec.md']);
  assert.deepEqual(pieces.map((p) => [p.n, p.path, p.hunk === null]), [
    [1, 'bin.dat', true], [2, 'blocks.txt', false], [3, 'blocks.txt', false], [4, 'empty.txt', true], [5, 'mode.sh', true],
    [6, 'q\tt.txt', false], [7, 'sp ace.txt', false],
  ]);
  const { text: body, hunk, ...numbers } = pieces[1];
  assert.deepEqual(numbers, { n: 2, path: 'blocks.txt', oldStart: 1, oldLen: 3, newStart: 1, newLen: 11, added: 8, removed: 0 });
  assert.match(hunk, /^@@ -1,3 \+1,11 @@/);
  assert.equal(body, `${hunk}\n${NEWS.map((l) => `+${l}`).join('\n')}\n {\n  one\n  two\n`);
  assert.deepEqual([pieces[2].oldStart, pieces[2].newStart, pieces[2].added, pieces[2].removed], [33, 41, 1, 1]);
  assert.deepEqual(files.map((f) => [f.path, f.whole, f.pieces]), [
    ['bin.dat', true, [1]], ['blocks.txt', false, [2, 3]], ['empty.txt', true, [4]], ['mode.sh', true, [5]],
    ['q\tt.txt', false, [6]], ['sp ace.txt', false, [7]],
  ]);
  assert.ok(files[1].header[0].startsWith('diff --git a/blocks.txt b/blocks.txt'));
  // a whole-file piece carries its whole block, the binary patch included, not only the header
  assert.match(pieces[0].text, /^diff --git a\/bin\.dat b\/bin\.dat\n[\s\S]*GIT binary patch\n/);
  assert.ok(!pieces[0].text.includes('diff --git a/blocks.txt'));

  const all = r.parse(base, raw);
  assert.equal(all.pieces.length, 8);
  assert.deepEqual(all.pieces.filter((p) => p.path === 'docs/spec.md').map((p) => p.n), [4]);
});

test('okPlan enforces every line of the plan JSON', () => {
  const pieces = [{ n: 1, path: 'a.js' }, { n: 2, path: 'a.js' }, { n: 3, path: 'b.js' }];
  const c = (over) => ({ message: 'feat: one', files: [], pieces: [], ...over });
  const two = (first, second) => ({ commits: [c({ pieces: [1, 2], ...first }), c({ pieces: [3], ...second })] });
  assert.equal(okPlan(two(), pieces), true);
  assert.equal(okPlan({ single: null, commits: [c({ files: ['a.js'] }), c({ files: ['b.js'], message: 'fix: two\n\nbody' })] }, pieces), true);
  assert.deepEqual(ownedPieces({ commits: [c({ files: ['b.js'], pieces: [1] }), c({ pieces: [2] })] }, pieces), [[1, 3], [2]]);

  // one commit needs a reason
  const one = (single) => ({ single, commits: [c({ files: ['a.js', 'b.js'] })] });
  assert.equal(okPlan(one('one rename across both files'), pieces), true);
  for (const single of [undefined, null, '', '  ', 7, true]) assert.equal(okPlan(one(single), pieces), false, `single ${JSON.stringify(single)}`);
  assert.equal(okPlan({ single: '', ...two() }, pieces), false);

  const bad = {
    'no plan': null,
    'empty commits': { commits: [] },
    'commits not an array': { commits: {} },
    'first line of 73 characters': two({ message: 'x'.repeat(73) }),
    'empty first line': two({ message: '\n\nbody' }),
    'second line not empty': two({ message: 'feat: one\nbody' }),
    'a Foureyes-Step line': two({ message: 'feat: one\n\nFoureyes-Step: id task 1 1' }),
    'message not a string': two({ message: 5 }),
    'unknown path': two({ files: ['c.js'], pieces: [1, 2] }),
    'unknown piece number': two({}, { pieces: [3, 4] }),
    'piece owned twice by number': two({}, { pieces: [2, 3] }),
    'piece owned twice by file': two({ files: ['a.js'], pieces: [] }, { files: ['a.js', 'b.js'], pieces: [] }),
    'piece owned by file and by number': two({ files: ['a.js'], pieces: [1] }),
    'piece owned by nobody': two({ pieces: [1] }),
    'commit with no files and no pieces': { commits: [c({ pieces: [1, 2, 3] }), c()] },
    'files missing': two({ files: undefined }),
    'same file twice in one commit': two({ files: ['a.js', 'a.js'], pieces: [] }),
  };
  for (const [name, plan] of Object.entries(bad)) assert.equal(okPlan(plan, pieces), false, name);
  assert.equal(okPlan(two({ message: 'x'.repeat(72) }), pieces), true);
});

test('a later hunk committed first lands in its own block among identical ones', (t) => {
  const r = makeRepo(t);
  r.write('f.txt', text(blocks(8)));
  const base = r.commit('base');
  r.write('f.txt', text([...NEWS, ...edit(blocks(8), 5, 'THREE')]));
  const raw = r.commit('raw');
  const parsed = r.parse(base, raw);
  assert.match(parsed.pieces[1].hunk, /^@@ -41,7 \+49,7 @@/);

  // alone, the hunk sits where the base has it; after the insertion, 8 lines further on both sides
  assert.match(patchFor(parsed.files[0], [parsed.pieces[1]], []), /\n@@ -41,7 \+41,7 @@\n/);
  assert.match(patchFor(parsed.files[0], [parsed.pieces[1]], [parsed.pieces[0]]), /\n@@ -49,7 \+49,7 @@\n/);
  assert.match(patchFor(parsed.files[0], parsed.pieces, []), /\n@@ -1,3 \+1,11 @@\n[^]*\n@@ -41,7 \+49,7 @@\n/);

  const plan = { commits: [{ message: 'fix: block five', files: [], pieces: [2] }, { message: 'feat: the news', files: [], pieces: [1] }] };
  assert.equal(okPlan(plan, parsed.pieces), true);
  const built = buildHistory(r.ctx, { baseSha: base, rawHead: raw, plan, parsed, keptDocs: [], topic: 't', commitPrefix: null, trailers: [] });
  assert.equal(built.ok, true, built.reason);
  assert.equal(r.blob(built.commits[0].sha, 'f.txt'), text(edit(blocks(8), 5, 'THREE')));
  assert.equal(r.blob(built.head, 'f.txt'), r.blob(raw, 'f.txt'));
  assert.equal(checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: built.head, dropped: [], count: 2 }), null);
});

test('a hunk subset of one file applies at its recomputed position', (t) => {
  const r = makeRepo(t);
  const start = blocks(9);
  const final = [...NEWS, ...edit(edit(edit(start, 2, 'TWO'), 4, 'FOUR'), 6, 'SIX')];
  r.write('f.txt', text(start));
  const base = r.commit('base');
  r.write('f.txt', text(final));
  const raw = r.commit('raw');
  const parsed = r.parse(base, raw);
  assert.equal(parsed.pieces.length, 4);
  assert.equal(parsed.pieces[0].newLen - parsed.pieces[0].oldLen, 8);

  const plan = { commits: [
    { message: 'feat: the news', files: [], pieces: [1] },
    { message: 'fix: block six', files: [], pieces: [4] },
    { message: 'fix: the rest', files: [], pieces: [2, 3] },
  ] };
  assert.equal(okPlan(plan, parsed.pieces), true);
  const built = buildHistory(r.ctx, { baseSha: base, rawHead: raw, plan, parsed, keptDocs: [], topic: 't', commitPrefix: null, trailers: [] });
  assert.equal(built.ok, true, built.reason);
  assert.deepEqual(built.commits.map((c) => c.subject), ['feat: the news', 'fix: block six', 'fix: the rest']);
  assert.equal(r.blob(built.commits[0].sha, 'f.txt'), text([...NEWS, ...start]));
  assert.equal(r.blob(built.commits[1].sha, 'f.txt'), text([...NEWS, ...edit(start, 6, 'SIX')]));
  assert.equal(r.blob(built.commits[2].sha, 'f.txt'), text(final));
  assert.equal(built.head, built.commits[2].sha);
  assert.equal(r.ok(['rev-parse', `${built.commits[0].sha}^`]), base);
  assert.equal(checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: built.head, dropped: [], count: 3 }), null);
});

test('no code pieces: one docs(spec) commit for a kept doc, the base itself when every doc is dropped', (t) => {
  const r = makeRepo(t);
  r.write('a.txt', 'a\n');
  const base = r.commit('base');
  r.write('docs/spec.md', 'spec\n');
  const raw = r.commit('raw');
  const parsed = r.parse(base, raw, ['docs/spec.md']);
  assert.deepEqual(parsed, { files: [], pieces: [] });
  const args = { baseSha: base, rawHead: raw, plan: null, parsed, topic: 'tidy', commitPrefix: null, trailers: [] };

  const kept = buildHistory(r.ctx, { ...args, keptDocs: ['docs/spec.md'] });
  assert.equal(kept.ok, true, kept.reason);
  assert.deepEqual(kept.commits.map((c) => c.subject), ['docs(spec): tidy design and build record']);
  assert.equal(kept.head, kept.commits[0].sha);
  assert.equal(checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: kept.head, dropped: [], count: 1 }), null);

  const dropped = buildHistory(r.ctx, { ...args, keptDocs: [] });
  assert.deepEqual(dropped, { ok: true, head: base, commits: [] });
  assert.equal(checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: base, dropped: ['docs/spec.md'], count: 0 }), null);

  // a null plan with pieces left is a failed build, not an empty history
  const left = buildHistory(r.ctx, { ...args, parsed: r.parse(base, raw), keptDocs: [] });
  assert.equal(left.ok, false);
  assert.equal(typeof left.reason, 'string');
});

test('a text-conversion driver and the prefix settings do not change the patch', (t) => {
  const r = makeRepo(t);
  r.ok(['config', 'diff.up.textconv', 'tr a-z A-Z <']);
  r.ok(['config', 'diff.noprefix', 'true']);
  r.ok(['config', 'diff.mnemonicPrefix', 'true']);
  r.write('.gitattributes', '*.txt diff=up\n');
  r.write('f.txt', text(blocks(6)));
  const base = r.commit('base');
  r.write('f.txt', text(edit(edit(blocks(6), 1, 'ONE'), 4, 'FOUR')));
  const raw = r.commit('raw');
  const parsed = r.parse(base, raw);
  assert.deepEqual(parsed.pieces.map((p) => p.path), ['f.txt', 'f.txt']);
  assert.match(parsed.pieces[0].text, /\n- three\n\+ ONE\n/);

  const plan = { commits: [{ message: 'fix: four', files: [], pieces: [2] }, { message: 'fix: one', files: [], pieces: [1] }] };
  const built = buildHistory(r.ctx, { baseSha: base, rawHead: raw, plan, parsed, keptDocs: [], topic: 't', commitPrefix: null, trailers: [] });
  assert.equal(built.ok, true, built.reason);
  assert.equal(r.blob(built.commits[0].sha, 'f.txt'), text(edit(blocks(6), 4, 'FOUR')));
  assert.equal(checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: built.head, dropped: [], count: 2 }), null);
});

test('tidyBase moves past an unbroken run of the branch\'s own doc-only step commits and no further', (t) => {
  const r = makeRepo(t);
  const docs = ['docs/s.md', 'docs/s.md.tasks.json'];
  const at = (baseSha) => tidyBase(r.ctx, { baseSha, branch: 'main', docs });
  r.write('a.txt', 'a\n');
  const c0 = r.commit('init');
  r.write('docs/s.md', 'spec\n');
  const d1 = r.commit('docs: spec\n\nFoureyes-Step: run spec - 1');
  r.write('docs/s.md.tasks.json', '{}\n');
  const d2 = r.commit('docs: tasks\n\nFoureyes-Step: run spec - 2');
  assert.equal(at(c0), c0);
  assert.equal(at(d2), c0);

  r.ok(['branch', 'other', d1]);
  assert.equal(at(d2), d1);
  r.ok(['branch', '-D', 'other']);
  r.ok(['update-ref', 'refs/remotes/origin/main', d2]);
  assert.equal(at(d2), d2);
  r.ok(['update-ref', '-d', 'refs/remotes/origin/main']);
  assert.equal(at(d2), c0);

  r.write('docs/s.md', 'spec, by hand\n');
  const plain = r.commit('docs: no trailer');
  assert.equal(at(plain), plain);
  r.write('docs/s.md', 'spec again\n');
  r.write('a.txt', 'b\n');
  const code = r.commit('feat: code too\n\nFoureyes-Step: run task 1 1');
  assert.equal(at(code), code);
  r.write('docs/s.md', 'spec once more\n');
  const top = r.commit('docs: above code\n\nFoureyes-Step: run spec - 3');
  assert.equal(at(top), code);
  // the key quoted in a body that ends in prose is no trailer
  r.write('docs/s.md', 'spec, quoted\n');
  const quoted = r.commit('docs: quoting\n\nFoureyes-Step: run spec - 4\n\nand ordinary prose after it');
  assert.equal(at(quoted), quoted);
});

test('added, deleted, binary and mode-only files are built from the raw head and nothing of the repository moves', (t) => {
  const r = makeRepo(t);
  r.write('del.txt', 'gone\n');
  r.write('mode.sh', 'echo\n');
  r.write('bin.dat', Buffer.from([0, 1, 2, 3]));
  const base = r.commit('base');
  rmSync(join(r.dir, 'del.txt'));
  r.write('new.txt', 'new\n');
  chmodSync(join(r.dir, 'mode.sh'), 0o755);
  r.write('bin.dat', Buffer.from([0, 9, 9, 0, 255, 254]));
  const raw = r.commit('raw');
  r.write('staged.txt', 'staged\n');
  r.ok(['add', 'staged.txt']);
  r.write('untracked.txt', 'untracked\n');
  const seen = () => [r.ok(['rev-parse', 'HEAD']), r.ok(['symbolic-ref', 'HEAD']), r.ok(['rev-parse', 'refs/heads/main']), r.ok(['ls-files', '-s']), r.ok(['status', '--porcelain'])];
  const before = seen();

  const parsed = r.parse(base, raw);
  assert.deepEqual(parsed.files.map((f) => f.path), ['bin.dat', 'del.txt', 'mode.sh', 'new.txt']);
  const plan = { commits: [{ message: 'feat: swap files', files: ['new.txt', 'del.txt'], pieces: [] }, { message: 'chore: the rest', files: ['bin.dat'], pieces: [3] }] };
  assert.equal(okPlan(plan, parsed.pieces), true);
  const built = buildHistory(r.ctx, { baseSha: base, rawHead: raw, plan, parsed, keptDocs: [], topic: 't', commitPrefix: null, trailers: [] });
  assert.equal(built.ok, true, built.reason);
  assert.equal(r.ok(['diff-tree', '-r', '--name-only', '--no-commit-id', built.commits[0].sha]), 'del.txt\nnew.txt');
  assert.match(r.ok(['ls-tree', built.head, '--', 'mode.sh']), /^100755 /);
  assert.equal(checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: built.head, dropped: [], count: 2 }), null);
  assert.deepEqual(seen(), before);
  assert.deepEqual(readdirSync(r.ctx.runDir), []);

  // a commit that changes nothing fails the build
  const twice = { commits: [plan.commits[0], { message: 'x', files: [], pieces: [] }, plan.commits[1]] };
  assert.equal(buildHistory(r.ctx, { baseSha: base, rawHead: raw, plan: twice, parsed, keptDocs: [], topic: 't', commitPrefix: null, trailers: [] }).ok, false);
  assert.deepEqual(seen(), before);
});

test('a type change is one whole-file piece, and a directory that replaced a file is built from its own files', (t) => {
  const r = makeRepo(t);
  r.write('cfg', 'plain\n');
  r.write('dir', 'a file now\n');
  r.write('other.txt', 'o\n');
  const base = r.commit('base');
  rmSync(join(r.dir, 'cfg'));
  symlinkSync('other.txt', join(r.dir, 'cfg'));
  rmSync(join(r.dir, 'dir'));
  r.write('dir/inside.txt', 'in\n');
  const raw = r.commit('raw');
  const parsed = r.parse(base, raw);
  assert.deepEqual(parsed.files.map((f) => [f.path, f.whole, f.pieces.length]), [['cfg', true, 1], ['dir', false, 1], ['dir/inside.txt', false, 1]]);
  assert.match(parsed.pieces[0].text, /deleted file mode 100644[\s\S]*new file mode 120000/);
  const n = (p) => parsed.pieces.find((x) => x.path === p).n;
  const plan = { commits: [{ message: 'feat: cfg is a link', files: [], pieces: [n('cfg')] }, { message: 'feat: dir', files: ['dir', 'dir/inside.txt'], pieces: [] }] };
  assert.equal(okPlan(plan, parsed.pieces), true);
  const built = buildHistory(r.ctx, { baseSha: base, rawHead: raw, plan, parsed, keptDocs: [], topic: 't', commitPrefix: null, trailers: [] });
  assert.equal(built.ok, true, built.reason);
  assert.equal(checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: built.head, dropped: [], count: 2 }), null);
});

test('signing: tidyBase ignores log.showSignature output, and commit.gpgSign signs the tidied commits', (t) => {
  const r = makeRepo(t);
  const key = join(r.ctx.runDir, '..', 'sign-key');
  assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]).status, 0);
  writeFileSync(`${key}.signers`, `t@example.com ${readFileSync(`${key}.pub`, 'utf8')}`);
  for (const [k, v] of [['gpg.format', 'ssh'], ['user.signingkey', key], ['gpg.ssh.allowedSignersFile', `${key}.signers`], ['commit.gpgsign', 'true'], ['log.showSignature', 'true']]) r.ok(['config', k, v]);
  r.write('a.txt', 'a\n');
  const c0 = r.commit('init');
  r.write('docs/s.md', 'spec\n');
  const signed = r.commit('docs: by hand, signed, no trailer');
  assert.equal(tidyBase(r.ctx, { baseSha: signed, branch: 'main', docs: ['docs/s.md'] }), signed);

  r.write('a.txt', 'b\n');
  const raw = r.commit('raw');
  const parsed = r.parse(signed, raw);
  const built = buildHistory(r.ctx, { baseSha: signed, rawHead: raw, plan: { single: 'one change', commits: [{ message: 'feat: b', files: ['a.txt'], pieces: [] }] }, parsed, keptDocs: [], topic: 't', commitPrefix: null, trailers: [] });
  assert.equal(built.ok, true, built.reason);
  assert.match(r.ok(['cat-file', 'commit', built.head]), /^gpgsig /m);
  void c0;
});

test('kept docs come first in their own commit; the prefix and the trailers are on every commit', (t) => {
  const r = makeRepo(t);
  r.write('a.txt', 'a\n');
  r.write('docs/old.md', 'old\n');
  const base = r.commit('base');
  r.write('a.txt', 'b\n');
  r.write('docs/spec.md', 'spec\n');
  r.write('docs/spec.md.tasks.json', '{}\n');
  rmSync(join(r.dir, 'docs/old.md'));
  const raw = r.commit('raw');
  const keptDocs = ['docs/spec.md', 'docs/old.md'];
  const parsed = r.parse(base, raw, [...keptDocs, 'docs/spec.md.tasks.json']);
  const plan = { single: 'one line', commits: [{ message: 'feat: b\n\nwhy b', files: ['a.txt'], pieces: [] }] };
  const args = { baseSha: base, rawHead: raw, plan, parsed, keptDocs, topic: 'tidy' };

  const plainRun = buildHistory(r.ctx, { ...args, commitPrefix: null, trailers: [] });
  assert.equal(plainRun.ok, true, plainRun.reason);
  assert.deepEqual(plainRun.commits.map((c) => c.subject), ['docs(spec): tidy design and build record', 'feat: b']);
  assert.equal(r.ok(['diff-tree', '-r', '--name-only', '--no-commit-id', plainRun.commits[0].sha]), 'docs/old.md\ndocs/spec.md');
  assert.equal(r.ok(['log', '-1', '--format=%B', plainRun.head]), 'feat: b\n\nwhy b');
  assert.equal(checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: plainRun.head, dropped: ['docs/spec.md.tasks.json'], count: 2 }), null);

  const trailers = ['Reviewed-By: someone', 'Ticket: X-1'];
  const marked = buildHistory(r.ctx, { ...args, commitPrefix: '[wip]', trailers });
  assert.equal(marked.ok, true, marked.reason);
  assert.deepEqual(marked.commits.map((c) => c.subject), ['[wip] docs(spec): tidy design and build record', '[wip] feat: b']);
  for (const c of marked.commits) {
    const message = r.ok(['log', '-1', '--format=%B', c.sha]);
    assert.ok(message.startsWith(`${c.subject}\n`), message);
    assert.ok(message.endsWith(`\n\n${trailers.join('\n')}`), message);
    assert.doesNotMatch(message, /Foureyes-Step:/);
  }
  assert.equal(r.ok(['log', '-1', '--format=%B', marked.head]), `[wip] feat: b\n\nwhy b\n\n${trailers.join('\n')}`);
});

test('checkHistory names a difference outside the dropped paths, a dropped path that is still there and a wrong count', (t) => {
  const r = makeRepo(t);
  r.write('a.txt', 'a\n');
  const base = r.commit('base');
  r.write('a.txt', 'b\n');
  r.write('docs/spec.md', 'spec\n');
  const raw = r.commit('raw');
  assert.equal(checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: raw, dropped: [], count: 1 }), null);

  const other = checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: base, dropped: ['docs/spec.md'], count: 0 });
  assert.match(other, /a\.txt/);
  const still = checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: raw, dropped: ['docs/spec.md'], count: 1 });
  assert.match(still, /docs\/spec\.md/);
  assert.equal(typeof checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: raw, dropped: [], count: 2 }), 'string');
  assert.equal(typeof checkHistory(r.ctx, { baseSha: raw, rawHead: base, head: base, dropped: [], count: 0 }), 'string');
});

test('checkHistory sees a changed submodule link that the diff settings hide', (t) => {
  const r = makeRepo(t);
  r.write('a.txt', 'a\n');
  const base = r.commit('base');
  r.ok(['config', 'diff.ignoreSubmodules', 'all']);
  const linked = (id) => {
    r.ok(['update-index', '--add', '--cacheinfo', `160000,${id.repeat(40)},sub`]);
    return r.ok(['commit-tree', r.ok(['write-tree']), '-p', base, '-m', `link ${id}`]);
  };
  const raw = linked('a');
  const head = linked('b');
  assert.equal(checkHistory(r.ctx, { baseSha: base, rawHead: raw, head: raw, dropped: [], count: 1 }), null);
  const diff = checkHistory(r.ctx, { baseSha: base, rawHead: raw, head, dropped: [], count: 1 });
  assert.equal(typeof diff, 'string');
  assert.notEqual(diff, '');
});
