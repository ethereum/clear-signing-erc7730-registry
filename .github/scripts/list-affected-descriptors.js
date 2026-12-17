#!/usr/bin/env node
/**
 * Lists ERC-7730 descriptors affected by a set of changed files, following
 * "includes" references transitively.
 *
 * Only the newest revision of a descriptor counts. descriptor-files.js has
 * the rules for the file names. A descriptor is affected when:
 * - its newest revision is a new or a changed file, or
 * - its testsv2 file (registry/<entity>/testsv2/<name>.tests.json) changed, or
 * - any file in its transitive "includes" chain changed — e.g. a shared
 *   ercs/*.json file, or an entity-local common file (which may itself
 *   include another shared file).
 *
 * Changed files are passed whitespace-separated via the CHANGED_FILES
 * environment variable and/or as CLI arguments, as paths relative to the
 * repository root (the current working directory). Deleted files may be
 * passed too: a descriptor whose includes chain references a now-missing
 * changed file is still reported as affected.
 *
 * With the optional BASE_ROOT environment variable (a directory that holds
 * the registry/ and ercs/ trees of the base), a changed file with the same
 * JSON as its base version is not a change. "erc7730 format" changes only
 * the layout of the files, and a late attestation can change only the number
 * in the name of the newest revision.
 *
 * The optional ADDED_FILES, MODIFIED_FILES, RENAMED_FILES and DELETED_FILES
 * environment variables carry the same paths split by what the pull request
 * did to each file (a renamed file counts as modified). They only feed the
 * "changes" map below; they never change which descriptors are affected.
 *
 * Prints a JSON object to stdout:
 *   {
 *     "affected_descriptors": [...],  // repo-relative descriptor paths, sorted
 *     "matrix": [{"descriptor", "base_descriptor", "test_file", "entity", "descriptor_name"}, ...],
 *     "missing_tests": [...],         // affected descriptors with no test file
 *     "changes": {...},               // per affected descriptor, see below
 *     "has_affected": true|false,     // at least one affected descriptor
 *     "has_tests": true|false         // at least one matrix entry
 *   }
 *
 * "matrix" only contains affected descriptors that have an existing testsv2
 * file, in the shape consumed by the Descriptor Tests workflow.
 * "descriptor_name" has no number and no hash. "base_descriptor" is the path
 * of the newest revision below BASE_ROOT, or null.
 *
 * "changes" says, for each affected descriptor, what the pull request did to
 * it: {"descriptor": added|modified|deleted|unchanged, "tests": the same for
 * its testsv2 file, "includes": [...]}. "includes" lists the changed files of
 * the descriptor's includes chain, sorted — a deleted shared file stays in
 * the chain, so it appears here too. The test report reads this map from the
 * pr-context artifact, so the labels come from the pull request's own changed
 * files and never from a comparison against the base branch.
 */

const fs = require('fs');
const path = require('path');

const { newestRevisions, parseDescriptorPath, testFileOf } = require('./descriptor-files');

const repoRoot = process.cwd();

/** Repo-relative path with forward slashes. */
function rel(absPath) {
  return path.relative(repoRoot, absPath).split(path.sep).join('/');
}

/**
 * Transitive closure of "includes" references of a file, as repo-relative
 * paths. Missing include targets are still part of the closure (a dangling
 * include means the includer is affected by the target's change/deletion);
 * unreadable files and external URLs terminate the chain with a warning.
 */
function includeClosure(absFile) {
  const closure = new Set();
  const visited = new Set([absFile]);
  const stack = [absFile];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current !== absFile) closure.add(rel(current));
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(current, 'utf8'));
    } catch (e) {
      process.stderr.write(`warning: cannot read ${rel(current)}: ${e.message}\n`);
      continue;
    }
    const ref = doc.includes;
    if (typeof ref !== 'string' || ref === '') continue;
    if (/^https?:\/\//.test(ref)) {
      process.stderr.write(`warning: external include not followed in ${rel(current)}: ${ref}\n`);
      continue;
    }
    const target = path.resolve(path.dirname(current), ref);
    if (!visited.has(target)) {
      visited.add(target);
      stack.push(target);
    }
  }
  return closure;
}

/**
 * JSON text without the whitespace between tokens, and with each string in
 * one escape form ("→" and "→" are the same). Key order, duplicate keys
 * and number text stay as they are: JSON.parse would drop or round them.
 * Throws when the text is not JSON.
 */
function normalizeJson(text) {
  JSON.parse(text);
  return text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (token) =>
    token[0] === '"' ? JSON.stringify(JSON.parse(token)) : ''
  );
}

/** The paths of a whitespace-separated environment variable. */
function envFiles(name) {
  return (process.env[name] || '')
    .split(/\s+/)
    .map((f) => f.trim().replace(/^\.\//, ''))
    .filter((f) => f !== '');
}

function main() {
  const changed = new Set([
    ...process.argv.slice(2).map((f) => f.trim().replace(/^\.\//, '')).filter((f) => f !== ''),
    ...envFiles('CHANGED_FILES'),
  ]);

  if (process.env.BASE_ROOT) {
    const json = (root, file) => normalizeJson(fs.readFileSync(path.join(root, file), 'utf8'));
    for (const file of changed) {
      try {
        if (json(repoRoot, file) === json(process.env.BASE_ROOT, file)) changed.delete(file);
      } catch {
        // Not in the base, or not JSON: a change.
      }
    }
  }

  // What the pull request did to one file. A renamed file counts as
  // modified. A file in none of the lists is unchanged.
  const deletedFiles = new Set(envFiles('DELETED_FILES'));
  const addedFiles = new Set(envFiles('ADDED_FILES'));
  const modifiedFiles = new Set([...envFiles('MODIFIED_FILES'), ...envFiles('RENAMED_FILES')]);
  const kind = (file) =>
    deletedFiles.has(file) ? 'deleted'
    : addedFiles.has(file) ? 'added'
    : modifiedFiles.has(file) ? 'modified'
    : 'unchanged';

  const newest = newestRevisions(repoRoot);
  const baseNewest = process.env.BASE_ROOT ? newestRevisions(process.env.BASE_ROOT) : new Map();
  const descriptors = [...newest.values()].map((revision) => revision.path).sort();

  /** True when the newest revision has the JSON of the newest one in the base. */
  const sameAsBase = (id) => {
    const before = baseNewest.get(id);
    if (!before) return false;
    try {
      const text = (root, file) => normalizeJson(fs.readFileSync(path.join(root, file), 'utf8'));
      return text(repoRoot, newest.get(id).path) === text(process.env.BASE_ROOT, before.path);
    } catch {
      return false;
    }
  };

  // The file of the newest revision is new after each change, so the base
  // says if the descriptor is new.
  const descriptorKind = (id) => {
    const change = kind(newest.get(id).path);
    if (baseNewest.has(id)) return change === 'unchanged' && sameAsBase(id) ? 'unchanged' : 'modified';
    return change;
  };

  const affected = new Set();
  const changedShared = [];

  for (const file of changed) {
    if (!file.endsWith('.json')) continue;
    if (/(^|\/)tests\//.test(file)) continue; // legacy tests/ fixtures — not covered here
    const testMatch = file.match(/^(.*)\/testsv2\/([^/]+)\.tests\.json$/);
    if (testMatch) {
      const descriptor = newest.get(`${testMatch[1].replace(/^registry\//, '')}/${testMatch[2]}`);
      if (descriptor) affected.add(descriptor.path);
      continue;
    }
    if (file.endsWith('.tests.json')) continue;
    const revision = parseDescriptorPath(file);
    if (revision) {
      // A change of an old revision affects nothing. If a file was deleted,
      // a different file can be the newest revision now.
      const current = newest.get(revision.id);
      const gone = !fs.existsSync(path.join(repoRoot, file));
      if (current && (current.path === file || gone) && !sameAsBase(revision.id)) affected.add(current.path);
    } else {
      // Not a descriptor: potentially a shared file included by descriptors.
      changedShared.push(file);
    }
  }

  if (changedShared.length > 0) {
    for (const descriptor of descriptors) {
      if (affected.has(descriptor)) continue;
      const closure = includeClosure(path.join(repoRoot, descriptor));
      if (changedShared.some((f) => closure.has(f))) affected.add(descriptor);
    }
  }

  const affectedSorted = [...affected].sort();
  const matrix = [];
  const missingTests = [];
  const changes = {};
  for (const descriptor of affectedSorted) {
    const { id, entity, name } = parseDescriptorPath(descriptor);
    const testFile = testFileOf(id);
    changes[descriptor] = {
      descriptor: descriptorKind(id),
      tests: kind(testFile),
      includes: [...includeClosure(path.join(repoRoot, descriptor))]
        .filter((f) => changed.has(f))
        .sort(),
    };
    if (!fs.existsSync(path.join(repoRoot, testFile))) {
      missingTests.push(descriptor);
      continue;
    }
    matrix.push({
      descriptor,
      base_descriptor: baseNewest.get(id)?.path ?? null,
      test_file: testFile,
      entity,
      descriptor_name: name,
    });
  }

  process.stdout.write(
    JSON.stringify({
      affected_descriptors: affectedSorted,
      matrix,
      missing_tests: missingTests,
      changes,
      has_affected: affectedSorted.length > 0,
      has_tests: matrix.length > 0,
    })
  );
}

if (require.main === module) {
  main();
}

// check-recommended-fields.js reuses the include walk, so the two scripts
// cannot disagree on what a descriptor includes.
module.exports = { includeClosure, rel, normalizeJson };
