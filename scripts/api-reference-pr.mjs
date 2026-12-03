// `node scripts/api-reference-pr.mjs [--sha <sha>] [--out <folder>] [--repo <owner/name>]` —
// prepares a pull request that brings the API reference up to a commit of the library's `main`.
// `.github/workflows/api-reference.yml` runs it and then publishes what it prepared: the pull
// request, or an issue when `gen:api` fails. Run locally, it changes only the local repository and
// pushes nothing.
//
//   --sha     a full commit SHA on the library's `main`; without it, `main`'s current tip
//   --out     where the result goes (default: a new temporary folder, printed at the end)
//   --repo    the docs repository the pull request is for (default: `$GITHUB_REPOSITORY`, else
//             software-mansion/react-native-screens-docs); its branches, pull requests and issues
//             are read
//   --write   only check `--sha` and write text for the workflow to `--out`, changing nothing:
//               pr-body   `body.md`, the pull request's body; it closes the issues the commit
//                         resolves
//               issue     with `--log`, the failure's issue: `issue.json` (`title`, and `existing`,
//                         the number of an open issue for the commit, or null), `issue.md` for a
//                         new issue and `comment.md` for the existing one
//               resolved  `resolved.json`, the open issues the commit resolves, and `close.md`, the
//                         comment that closes them
//             The workflow writes them this way in the jobs that publish, rather than taking them
//             from the one that ran `gen:api`.
//
// It runs `yarn gen:api --ref <sha>` on the checked-out commit. The result is one of:
//
//   changes     the reference changed: a commit with it on a new local branch,
//               `bot/api-reference-<sha>`, made without leaving the current branch
//   failed      `gen:api` failed: no branch, and the generated files as they were
//   no-changes  nothing changed but the lock file's commit: no branch
//   handled     the docs repository already has an open pull request from the branch: nothing to do
//
// `--out` gets `result.json` (`result`, `sha`, `branch`, `base`, and for `changes` `title`); after
// `gen:api` ran, `gen-api.log`; for `changes`, `branch.bundle`, the branch as a git bundle on top of
// `base`. On GitHub Actions `result`, `sha` and `branch` are also step outputs. Anything else ends
// the run with status 1 and the generated files as they were: a SHA that is not on the library's
// `main` or does not contain the lock's, a checkout whose lock is not `main`'s, a branch that exists
// without an open pull request, staged changes, uncommitted changes in `docs/` or the lock, files
// changed outside the API reference (left as they are).
//
// An issue for a failed commit is resolved by any commit that contains it and generates: the
// reference is generated from the library's whole tree, so that commit's reference has what the
// failed one changed. Whether the fix was in the docs or in the library does not matter.
//
// `gen:api` runs the library's code (its package manager and dependencies). It gets an environment
// without tokens or the files through which an Actions step reports results, and on Actions what it
// prints cannot run workflow commands. That only makes misuse harder: on Actions the boundary is
// the workflow's split into a job that runs this script with a read-only token and jobs that check
// what it prepared, write the commit and the text themselves and publish them. Whether `gen:api`
// failed or found nothing to change cannot be checked without running it again; a forged result
// can open, comment on or close a failure issue, and nothing more.

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const LIBRARY = 'software-mansion/react-native-screens';
const DOCS = 'software-mansion/react-native-screens-docs';
const LOCK_FILE = 'api-reference.lock.json';
const BOT = {
  name: 'github-actions[bot]',
  email: '41898282+github-actions[bot]@users.noreply.github.com',
};
/** How much of `gen:api`'s output a failed run's issue quotes: lines, then characters. */
const LOG_TAIL_LINES = 40;
const LOG_TAIL_CHARS = 20_000;
/** The first line of a failure's issue, which says what commit it is for. */
const ISSUE_MARKER = commit => `<!-- api-reference-failure: ${commit} -->`;
const ISSUE_MARKER_PATTERN = /^<!-- api-reference-failure: ([0-9a-f]{40}) -->$/;
const WRITES = ['pr-body', 'issue', 'resolved'];
/** What `gen:api` must not see: tokens, and the files an Actions step writes results into. */
const HIDDEN_FROM_GEN_API = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITHUB_OUTPUT',
  'GITHUB_ENV',
  'GITHUB_PATH',
  'GITHUB_STATE',
  'GITHUB_STEP_SUMMARY',
];

const inActions = process.env.GITHUB_ACTIONS === 'true';

function exit(message) {
  if (inActions) {
    // An annotation, so that the reason shows on the run's page.
    const escaped = message
      .replace(/%/g, '%25')
      .replace(/\r/g, '%0D')
      .replace(/\n/g, '%0A');
    console.error(`::error::${escaped}`);
  } else {
    console.error(`[api-reference-pr] ${message}`);
  }
  process.exit(1);
}

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    }).trimEnd();
  } catch (error) {
    if (error.code === 'ENOENT') exit(`${command} was not found on PATH.`);
    throw error;
  }
}

const git = (...args) => run('git', args);
const failure = error => (error.stderr || error.message).trim();

function gh(...args) {
  try {
    return run('gh', args);
  } catch (error) {
    exit(`gh ${args.join(' ')} failed:\n${failure(error)}`);
  }
}

const ghJson = (...args) => JSON.parse(gh(...args));

// The same root when run with `node` from another folder: `gen:api` and the paths below need it.
// `--out` is relative to the folder it was given in.
const callerDir = process.cwd();
const root = fileURLToPath(new URL('..', import.meta.url));
process.chdir(root);

const {
  values: {
    sha: shaArg,
    out: outArg,
    repo: repoArg,
    write,
    log: logArg,
  },
} = (() => {
  try {
    return parseArgs({
      options: {
        sha: { type: 'string' },
        out: { type: 'string' },
        repo: { type: 'string' },
        write: { type: 'string' },
        log: { type: 'string' },
      },
    });
  } catch (error) {
    exit(error.message);
  }
})();

if (write !== undefined && !WRITES.includes(write)) {
  exit(`--write takes ${WRITES.join(', ')}, not "${write}".`);
}
if (write && !outArg) exit('--write needs --out.');
if ((write === 'issue') !== (logArg !== undefined)) {
  exit('--write issue needs --log, and --log goes only with it.');
}

const repo = repoArg || process.env.GITHUB_REPOSITORY || DOCS;
// Outside the real docs repository (a fork testing the workflow) the pull request and the issue must
// not notify the people who merged library pull requests, nor add "mentioned this" to those pull
// requests' timelines, so mentions and references are written as code.
const notify = repo === DOCS;

// An empty `--sha`, as the workflow passes when its input is left empty, means `main`'s tip.
const sha = shaArg?.trim()
  ? shaArg.trim()
  : gh('api', `repos/${LIBRARY}/commits/main`, '--jq', '.sha');
if (!/^[0-9a-f]{40}$/.test(sha)) {
  exit(
    `"${sha}" is not a full commit SHA (40 lowercase hexadecimal characters).`,
  );
}
const short = sha.slice(0, 12);
const branch = `bot/api-reference-${sha}`;

// `compare/main...<sha>` is `behind` or `identical` exactly when `main` contains the commit. The
// reference is only ever generated from `main`, never from a pull request's branch.
let onMain;
try {
  onMain = run('gh', [
    'api',
    `repos/${LIBRARY}/compare/main...${sha}`,
    '--jq',
    '.status',
  ]);
} catch (error) {
  exit(
    `${LIBRARY} has no commit ${sha}, or GitHub could not compare it with main:\n${failure(error)}`,
  );
}
if (onMain !== 'behind' && onMain !== 'identical') {
  exit(
    `${sha} is not on ${LIBRARY}'s main (compared with main it is "${onMain}").`,
  );
}

// The commit must contain the one the checked-out reference comes from; an older one, or one that
// lacks part of its history, would take the reference back.
const previous = JSON.parse(readFileSync(LOCK_FILE, 'utf8')).commit;
const sincePrevious = gh(
  'api',
  `repos/${LIBRARY}/compare/${previous}...${sha}`,
  '--jq',
  '.status',
);
if (sincePrevious !== 'ahead' && sincePrevious !== 'identical') {
  exit(
    `${sha} does not contain ${previous}, which ${LOCK_FILE} records (compared with it, it is "${sincePrevious}"); generating from it would take the API reference back.`,
  );
}

// The checkout must have the reference `main` has now. A re-run of an earlier run checks out that
// run's commit, and would open a pull request against a reference that has moved on since. An
// issue does not depend on it: a failure, or a commit that generates, is what it is whatever
// `main` has, and on Actions `report` may run after another pull request moved the reference.
const checksMain = write === undefined || write === 'pr-body';
const mainLock =
  checksMain &&
  JSON.parse(
  Buffer.from(
    gh(
      'api',
      `repos/${repo}/contents/${LOCK_FILE}?ref=main`,
      '--jq',
      '.content',
    ),
    'base64',
  ).toString('utf8'),
).commit;
if (checksMain && mainLock !== previous) {
  exit(
    `${repo}'s main has the API reference from ${mainLock}, this checkout from ${previous}; run from an up-to-date main (on Actions, start a new run rather than re-running an old one).`,
  );
}

// The library pull request the commit came from, for the body. `merged_by` is only in a single
// pull request's data, not in the commit's list of pull requests.
const pullRequest = (() => {
  const merged = ghJson('api', `repos/${LIBRARY}/commits/${sha}/pulls`).find(
    pr => pr.merged_at && pr.base.ref === 'main',
  );
  if (!merged) return undefined;
  const { number, title, merged_by } = ghJson(
    'api',
    `repos/${LIBRARY}/pulls/${merged.number}`,
  );
  return { number, title, mergedBy: merged_by?.login };
})();

/** `text` as inline code, with a fence the text cannot close. */
function inlineCode(text) {
  const longest = Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map(ticks => ticks.length),
  );
  const fence = '`'.repeat(longest + 1);
  const padding = /^`|`$/.test(text) ? ' ' : '';
  return `${fence}${padding}${text}${padding}${fence}`;
}

/** `text` as a code block, with a fence the text cannot close. */
function codeBlock(text) {
  const longest = Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map(ticks => ticks.length),
  );
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

// Code spans keep a reference or a mention from linking outside the real docs repository. The
// title is always code: it can hold `@someone` or `#123`, which would notify or link the wrong
// issue here.
const libraryPr = number =>
  notify ? `${LIBRARY}#${number}` : inlineCode(`${LIBRARY}#${number}`);
const mention = login => (notify ? `@${login}` : inlineCode(`@${login}`));

const commitLink = `[\`react-native-screens@${short}\`](https://github.com/${LIBRARY}/commit/${sha})`;
const compareLink = `[${previous.slice(0, 12)}...${short}](https://github.com/${LIBRARY}/compare/${previous}...${sha})`;
const latest = pullRequest
  ? `The last library pull request in it is ${libraryPr(pullRequest.number)}, ${inlineCode(pullRequest.title)}${pullRequest.mergedBy ? `, merged by ${mention(pullRequest.mergedBy)}` : ''}.`
  : 'Its last commit was pushed to `main` without a pull request.';
const runUrl =
  process.env.GITHUB_RUN_ID &&
  `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;

/** The end of `gen:api`'s log. It may hold anything the library's code printed. */
function logTail(logFile) {
  return (
    readFileSync(logFile, 'utf8')
      // Terminal escape sequences, in case a tool writes them into a pipe anyway.
      .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
      .trimEnd()
      .split('\n')
      // Yarn's log groups for the job's log.
      .filter(line => !/^::(end)?group::/.test(line))
      .slice(-LOG_TAIL_LINES)
      .join('\n')
      // GitHub refuses a body over 65536 characters.
      .slice(-LOG_TAIL_CHARS)
  );
}

const quietNote = notify
  ? []
  : [
      `> Test run outside ${DOCS}: library pull requests and people are written as code, so nothing is linked or notified.`,
      '',
    ];

/**
 * The open failure issues of the docs repository: opened by `github-actions[bot]`, which only a
 * workflow of the repository with `issues: write` can be (today only this one), and with the
 * marker as their first line. A marker further down, such as one the library's
 * code printed into the quoted log, does not count.
 */
function failureIssues() {
  return gh(
    'api',
    '--paginate',
    `repos/${repo}/issues?state=open&creator=${encodeURIComponent(BOT.name)}&per_page=100`,
    '--jq',
    `.[] | select(.pull_request | not) | select(.user.login == "${BOT.name}") | {number, first: ((.body // "") | split("\n") | .[0])}`,
  )
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      const { number, first } = JSON.parse(line);
      const match = ISSUE_MARKER_PATTERN.exec(first.trim());
      return match ? [{ number, commit: match[1] }] : [];
    })
    .sort((a, b) => a.number - b.number);
}

/** The open failure issues whose commit `sha` is or contains. */
function resolvedIssues() {
  return failureIssues().filter(({ commit }) => {
    if (commit === sha) return true;
    try {
      const status = run('gh', [
        'api',
        `repos/${LIBRARY}/compare/${commit}...${sha}`,
        '--jq',
        '.status',
      ]);
      return status === 'ahead' || status === 'identical';
    } catch (error) {
      // A commit GitHub no longer finds is resolved by no one; the issue is closed by hand. Any
      // other error (a rate limit, a timeout) must not drop a closing silently.
      if (/HTTP (404|422)/.test(failure(error))) return false;
      exit(`Could not compare ${commit} with ${sha}:\n${failure(error)}`);
    }
  });
}

/** The pull request's body; it closes the issues the commit resolves when it is merged. */
function prBody() {
  const closes = resolvedIssues().map(({ number }) => `Closes #${number}`);
  return [
    '## Summary',
    '',
    ...quietNote,
    `Regenerates the API reference from ${commitLink} on the library's \`main\`: ${compareLink} since the reference on \`main\`. ${latest}`,
    ...(runUrl
      ? ['', `Prepared by the **api reference** workflow: ${runUrl}`]
      : []),
    ...(closes.length > 0 ? ['', ...closes] : []),
    '',
    '## Related main repo PR',
    '',
    pullRequest ? libraryPr(pullRequest.number) : 'N/A (no pull request)',
    '',
    '## Target version',
    '',
    '- [x] `next` (`main`) — the unreleased version',
    '',
    '## Test plan',
    '',
    '- [ ] **docs publish** passed on this pull request (a pull request opened by `GITHUB_TOKEN` waits for **Approve workflows to run**)',
    '',
  ].join('\n');
}

/** The failure's issue, with the end of the log in a code block. */
function issueBody(logFile) {
  return [
    ISSUE_MARKER(sha),
    ...quietNote,
    `\`yarn gen:api --ref ${sha}\` failed for ${commitLink} on the library's \`main\` (${compareLink} since the reference on \`main\`), so the API reference is not regenerated. ${latest}`,
    '',
    ...(runUrl ? [`The run: ${runUrl}`, ''] : []),
    'The end of the log (the whole log is in the run):',
    '',
    codeBlock(logTail(logFile)),
    '',
    '## What to do',
    '',
    "- If the docs need a change (a generator fix, a new family in `plugins/typedoc-rns/feature-map.mts`): make it in a pull request of its own to `main`, without generated files. Pull requests are squashed, so it stays a commit that can be cherry-picked to a version branch alone. Once it is merged, start a new run of **api reference** for this commit (Run workflow; a re-run of this one uses the code `main` had before the fix and stops). A new family's page and sidebar entry come after the regenerated reference, in a pull request of their own.",
    '- If the library needs a fix: fix it there, then start a run of **api reference** for the merged fix.',
    '- If the failure was temporary (a network error while fetching the library or its dependencies): start a new run of **api reference**.',
    '',
    "A pull request the workflow opens from now on for this commit, or for one that contains it, closes this issue when it is merged; a run for such a commit that finds nothing to change closes it at once. Otherwise, close it by hand.",
    '',
  ].join('\n');
}

/** What a run that fails again for the same commit adds to its issue. */
function commentBody(logFile) {
  return [
    `\`yarn gen:api --ref ${sha}\` failed again${runUrl ? `: ${runUrl}` : '.'}`,
    '',
    codeBlock(logTail(logFile)),
    '',
  ].join('\n');
}

/** What closes the issues a run with nothing to change resolves. */
function closeBody() {
  return [
    `The API reference generated from ${commitLink}, which contains the commit of this issue, is the one \`main\` has; nothing is left to regenerate.${runUrl ? ` The run: ${runUrl}` : ''}`,
    '',
  ].join('\n');
}

if (write) {
  const out = resolve(callerDir, outArg);
  mkdirSync(out, { recursive: true });
  if (write === 'pr-body') {
    writeFileSync(join(out, 'body.md'), prBody());
  } else if (write === 'issue') {
    const log = resolve(callerDir, logArg);
    const existing = failureIssues().find(({ commit }) => commit === sha);
    writeFileSync(
      join(out, 'issue.json'),
      `${JSON.stringify(
        {
          title: `API reference: gen:api failed for react-native-screens@${short}`,
          existing: existing?.number ?? null,
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(join(out, 'issue.md'), issueBody(log));
    writeFileSync(join(out, 'comment.md'), commentBody(log));
  } else {
    writeFileSync(
      join(out, 'resolved.json'),
      `${JSON.stringify(resolvedIssues().map(({ number }) => number))}\n`,
    );
    writeFileSync(join(out, 'close.md'), closeBody());
  }
  process.exit(0);
}

// A commit with an open pull request is handled: a run would otherwise write over fixes pushed to
// its branch. One whose pull request was closed or merged and whose branch is gone can run again;
// after a merge that finds nothing to change. A fork's pull request from a branch of the same name
// does not count.
const existing = ghJson(
  'pr',
  'list',
  '--repo',
  repo,
  '--head',
  branch,
  '--state',
  'open',
  '--json',
  'url,isCrossRepository',
).filter(pr => !pr.isCrossRepository);
const branchOnGitHub = (() => {
  try {
    run('gh', ['api', `repos/${repo}/branches/${branch}`, '--jq', '.name']);
    return true;
  } catch (error) {
    if (/HTTP 404/.test(failure(error))) return false;
    exit(`Could not check ${repo} for ${branch}:\n${failure(error)}`);
  }
})();
if (existing.length === 0 && branchOnGitHub) {
  exit(
    `${repo} has the branch ${branch} but no open pull request from it: an earlier run stopped half way, or its pull request was closed. Open a pull request from the branch by hand, or delete the branch and run again.`,
  );
}
if (existing.length === 0 && git('branch', '--list', branch)) {
  exit(
    `The local branch ${branch} exists; delete it (git branch -D ${branch}) and run again.`,
  );
}
// The commit takes the whole index, and the generated files must start from the checked-out
// commit, or it would carry someone's local edits. Other unstaged files do not matter.
try {
  git('diff', '--cached', '--quiet');
} catch {
  exit('There are staged changes; commit or unstage them first.');
}
if (git('status', '--porcelain', '--', 'docs', LOCK_FILE)) {
  exit(
    `docs/ or ${LOCK_FILE} has uncommitted changes; commit or discard them first.`,
  );
}

const out = outArg
  ? resolve(callerDir, outArg)
  : mkdtempSync(join(tmpdir(), 'api-reference-pr-'));
// Inside the repository the result's own files would count as changes; under `docs/` they would
// also be cleaned away with the generated files.
const outInRepo = relative(root, out);
const outIsInRepo = !outInRepo.startsWith('..') && !isAbsolute(outInRepo);
if (outIsInRepo && (outInRepo === '' || /^docs(\/|$)/.test(outInRepo))) {
  exit(`--out ${out} must be outside docs/ and not the repository's root.`);
}
mkdirSync(out, { recursive: true });
// A reused `--out` must not keep what an earlier run left.
for (const file of ['result.json', 'gen-api.log', 'branch.bundle']) {
  rmSync(join(out, file), { force: true });
}
const base = git('rev-parse', 'HEAD');

function finish(result, extra = {}) {
  const summary = { result, sha, branch, base, ...extra };
  writeFileSync(
    join(out, 'result.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
  );
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `result=${result}\nsha=${sha}\nbranch=${branch}\n`,
    );
  }
  const line = {
    changes: `The API reference changed; the pull request is prepared on \`${branch}\`.`,
    failed: `\`yarn gen:api --ref ${sha}\` failed; its log is in gen-api.log.`,
    'no-changes': `The API reference generated from ${LIBRARY}@${short} is the same as the checked-out one; nothing to do.`,
    handled: `${repo} already has a pull request from \`${branch}\`: ${extra.pullRequest}`,
  }[result];
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  }
  console.log(
    `[api-reference-pr] ${line}\n[api-reference-pr] Result in ${out}`,
  );
  process.exit(0);
}

if (existing.length > 0) finish('handled', { pullRequest: existing[0].url });

/**
 * Paths `git status` reports as changed or untracked (`-z` leaves them unquoted), without the
 * result's own files when `--out` is in the repository.
 */
const changedFiles = () =>
  git('status', '--porcelain', '-z', '--untracked-files=all')
    .split('\0')
    .filter(Boolean)
    .map(entry => entry.slice(3))
    .filter(file => !(outIsInRepo && file.startsWith(`${outInRepo}/`)));
const changedBefore = new Set(changedFiles());

const isGenerated = file =>
  file === LOCK_FILE ||
  (file.startsWith('docs/') && file.includes('/api-reference/'));
const inHead = new Set(
  git('ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', 'docs', LOCK_FILE)
    .split('\0')
    .filter(Boolean),
);

/** Puts generated files `gen:api` changed back as they were before it; they were clean. */
function restoreGenerated(files) {
  const tracked = files.filter(file => inHead.has(file));
  if (tracked.length > 0) {
    // Paths as they are, not as patterns: a `*` or `[` in a name matches only itself.
    git(
      '--literal-pathspecs',
      'restore',
      '--source=HEAD',
      '--staged',
      '--worktree',
      '--',
      ...tracked,
    );
  }
  for (const file of files.filter(file => !inHead.has(file))) {
    rmSync(join(root, file), { force: true });
  }
}

// `gen:api`'s output goes to the log and stays visible as it runs.
const logFile = join(out, 'gen-api.log');
const generated = await new Promise(done => {
  const log = createWriteStream(logFile);
  let ended = false;
  const end = (text, ok) => {
    if (ended) return;
    ended = true;
    log.end(text, () => done(ok));
  };
  const env = { ...process.env };
  for (const name of HIDDEN_FROM_GEN_API) delete env[name];
  // The library's code prints to the job's log; with workflow commands stopped, nothing it prints
  // can set an output, mask a value or annotate the run.
  const resume = inActions && randomUUID();
  if (resume) console.log(`::stop-commands::${resume}`);
  const child = spawn('yarn', ['gen:api', '--ref', sha], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  for (const [stream, target] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ]) {
    stream.on('data', chunk => {
      target.write(chunk);
      log.write(chunk);
    });
  }
  const finish = (text, ok) => {
    // On a line of its own, in case the output ended mid-line.
    if (resume) console.log(`\n::${resume}::`);
    end(text, ok);
  };
  child.on('error', error => finish(`${error.message}\n`, false));
  child.on('close', status => finish('', status === 0));
});

// What the run changed; files already changed before it (only possible outside the generated
// paths, checked above) are not its doing. Only these are restored or committed, so that an edit
// made elsewhere while `gen:api` runs stays as it is.
const changed = changedFiles().filter(file => !changedBefore.has(file));
const changedGenerated = changed.filter(isGenerated);
if (generated) {
  const outside = changed.filter(file => !isGenerated(file));
  if (outside.length > 0) {
    restoreGenerated(changedGenerated);
    exit(
      `Files outside the API reference changed while gen:api ran (left as they are; the generated files are restored):\n  ${outside.join('\n  ')}`,
    );
  }
} else {
  // What a failed run wrote half way is not kept.
  restoreGenerated(changedGenerated);
  finish('failed');
}

if (changedGenerated.every(file => file === LOCK_FILE)) {
  // The lock records the new commit after every run; on its own that is no reason for a pull
  // request, and the next one that changes the reference moves it.
  restoreGenerated(changedGenerated);
  finish('no-changes');
}

const title = `chore(docs): regenerate the API reference from react-native-screens@${short}`;

// The commit is made on the new branch, which is then left: the working tree ends where it began.
// Only the generated paths are staged, and nothing else was staged before.
const commitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: BOT.name,
  GIT_AUTHOR_EMAIL: BOT.email,
  GIT_COMMITTER_NAME: BOT.name,
  GIT_COMMITTER_EMAIL: BOT.email,
};
const startingBranch = (() => {
  try {
    return git('symbolic-ref', '--quiet', '--short', 'HEAD');
  } catch {
    return undefined; // a detached HEAD
  }
})();
let commitError;
git('switch', '--quiet', '-c', branch);
try {
  git('--literal-pathspecs', 'add', '--', ...changedGenerated);
  // The bot's commit does not run the user's hooks or signing, so it is the same everywhere.
  run(
    'git',
    [
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '--no-verify',
      '-m',
      title,
    ],
    { env: commitEnv },
  );
} catch (error) {
  commitError = error;
} finally {
  // Changes elsewhere in the working tree come along, as they went: the two commits differ only
  // in the generated paths.
  if (startingBranch) git('switch', '--quiet', startingBranch);
  else git('switch', '--quiet', '--detach', base);
}
if (commitError) {
  restoreGenerated(changedGenerated);
  git('branch', '--quiet', '-D', branch);
  exit(`Could not commit on ${branch}:\n${failure(commitError)}`);
}
git(
  'bundle',
  'create',
  join(out, 'branch.bundle'),
  `refs/heads/${branch}`,
  `^${base}`,
);

finish('changes', { title });
