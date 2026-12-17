#!/usr/bin/env node
/**
 * Checks the descriptor revisions, the included files, the attestations and
 * the index files of a pull request against its base commit.
 *
 * Usage: node .github/scripts/check-revisions.js --base <ref> [--index-files]
 *          [--late-files-out <file>] [--late-files-only]
 *   --index-files      also fail if the change touches an index file. Only
 *                      the index workflow writes these files.
 *   --late-files-out   in a shallow clone, write the revisions of a late
 *                      attestation to <file>. Their position needs the full
 *                      git history.
 *   --late-files-only  verify only those files. Needs the full git history.
 *
 * tools/scripts/lib/revisions.js has the rules. Each problem is an annotation
 * on the file that causes it.
 */

const fs = require('fs');
const path = require('path');
const { INDEX_FILES, allRevisions, annotation, loadRegistry } = require('../../tools/scripts/lib/registry-model.js');
const { checkRevisions, git, isShallow, loadRegistryAt, verifyLateFiles } = require('../../tools/scripts/lib/revisions.js');
const { verifyAttestation } = require('../../tools/scripts/lib/attestation.js');

const REPO_ROOT = path.resolve(__dirname, '../..');

function option(name) {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

async function main() {
  const baseRef = option('--base');
  if (!baseRef) {
    process.stderr.write('Usage: check-revisions.js --base <ref> [--index-files] [--late-files-out <file>] [--late-files-only]\n');
    process.exit(2);
  }

  const head = loadRegistry(REPO_ROOT);
  const base = loadRegistryAt(baseRef, REPO_ROOT);
  let errors;
  let lateFiles;
  try {
    ({ errors, lateFiles } = checkRevisions(base, head));
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true });
  }

  // A revision that comes with a late attestation is compared with the git
  // history. A shallow clone cannot do that: with --late-files-out, the
  // caller gets the list, fetches the history and runs --late-files-only.
  const lateOut = option('--late-files-out');
  let lateVerified = true;
  if (lateFiles.length && isShallow(REPO_ROOT)) {
    lateVerified = false;
    if (process.argv.includes('--late-files-only')) {
      process.stderr.write('The check of the late revisions needs the full git history of the base branch.\n');
      process.exit(2);
    }
  } else if (lateFiles.length) {
    errors.push(...verifyLateFiles(REPO_ROOT, baseRef, head, lateFiles));
  }
  if (lateOut) fs.writeFileSync(lateOut, lateVerified ? '' : lateFiles.map((file) => `${file}\n`).join(''));
  if (process.argv.includes('--late-files-only')) errors = errors.filter((entry) => lateFiles.includes(entry.file));

  if (!process.argv.includes('--late-files-only')) for (const attestation of head.attestations) {
    for (const message of await verifyAttestation(attestation)) errors.push({ file: attestation.path, message });
  }

  if (process.argv.includes('--index-files')) {
    const changed = git(['diff', '--name-only', baseRef, '--', ...INDEX_FILES], REPO_ROOT).split('\n').filter(Boolean);
    for (const file of changed) {
      errors.push({
        file,
        message: 'A pull request does not change the index files. A workflow builds them after the merge. Remove this file from the pull request.',
      });
    }
  }

  for (const { file, message } of errors) process.stdout.write(`${annotation(file, message)}\n`);
  if (errors.length) {
    process.stdout.write(`${errors.length} problem(s) found.\n`);
    process.exit(1);
  }
  if (!lateVerified && !lateOut) {
    process.stdout.write(
      `Not verified in this shallow clone: the position of ${lateFiles.length} revision(s) of a late attestation. CI verifies it with the full git history.\n`,
    );
  }
  process.stdout.write(
    `Revisions and attestations are consistent (${head.descriptors.size} descriptors, ${allRevisions(head).length} revisions, ${head.attestations.length} attestations).\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exit(1);
});
