import { execFileSync } from 'node:child_process';
import { generateNotes as generateConventionalNotes } from '@semantic-release/release-notes-generator';

export async function generateNotes(pluginConfig, context) {
  const { cwd, env, nextRelease } = context;
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN } = env;
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases/latest`, {
    headers: {
      'Accept': 'application/vnd.github+json',
      'Authorization': `Bearer ${GITHUB_TOKEN}`,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Cannot read the latest published GitHub release (HTTP ${response.status}).`);
  }

  const { tag_name: gitTag } = await response.json();
  if (typeof gitTag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(gitTag)) {
    throw new Error('Expected a published release with a stable version tag.');
  }

  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const gitHead = git('rev-parse', '--verify', `refs/tags/${gitTag}^{commit}`).trim();
  git('merge-base', '--is-ancestor', gitHead, nextRelease.gitHead);
  const fields = git('log', '-z', '--format=%H%x00%B', `${gitHead}..${nextRelease.gitHead}`, '--')
    .split('\0');
  const commits = [];
  for (let index = 0; index < fields.length - 1; index += 2) {
    commits.push({ hash: fields[index], message: fields[index + 1] });
  }

  return generateConventionalNotes(pluginConfig, {
    ...context,
    commits,
    lastRelease: { gitTag, gitHead },
  });
}
