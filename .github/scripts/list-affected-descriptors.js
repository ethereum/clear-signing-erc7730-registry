#!/usr/bin/env node
/**
 * Lists ERC-7730 descriptors affected by a set of changed files, following
 * "includes" references transitively.
 *
 * A descriptor (registry/<entity>/{calldata,eip712}-*.json) is affected when:
 * - the descriptor file itself changed, or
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
 * the layout of the files.
 *
 * The optional ADDED_FILES, MODIFIED_FILES, RENAMED_FILES and DELETED_FILES
 * environment variables carry the same paths split by what the pull request
 * did to each file (a renamed file counts as modified). They only feed the
 * "changes" map below; they never change which descriptors are affected.
 *
 * Prints a JSON object to stdout:
 *   {
 *     "affected_descriptors": [...],  // repo-relative descriptor paths, sorted
 *     "matrix": [{"descriptor", "test_file", "entity", "descriptor_name"}, ...],
 *     "missing_tests": [...],         // affected descriptors with no test file
 *     "changes": {...},               // per affected descriptor, see below
 *     "templates": [...],             // changed ercs/ templates that no descriptor includes
 *     "has_affected": true|false,     // at least one affected descriptor
 *     "has_tests": true|false         // at least one matrix entry
 *   }
 *
 * "matrix" only contains affected descriptors that have an existing testsv2
 * file, in the shape consumed by the Descriptor Tests workflow.
 *
 * "changes" says, for each affected descriptor, what the pull request did to
 * it: {"descriptor": added|modified|deleted|unchanged, "tests": the same for
 * its testsv2 file, "includes": [...]}. "includes" lists the changed files of
 * the descriptor's includes chain, sorted — a deleted shared file stays in
 * the chain, so it appears here too. The test report reads this map from the
 * pr-context artifact, so the labels come from the pull request's own changed
 * files and never from a comparison against the base branch.
 *
 * "templates" lists the changed ercs/{calldata,eip712}-*.json files that
 * exist and that no registry descriptor includes, sorted: a new template, or
 * one that lost its last user. Such a file affects no descriptor, so it has
 * no test and "has_affected" does not count it. The results comment names
 * it, so the reviewer knows that no test and no AI review ran for it.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = process.cwd();

const EXCLUDED_DIRS = new Set(['tests', 'testsv2', 'sigs']);

function isDescriptorBasename(name) {
  return /^(calldata|eip712)-.*\.json$/.test(name) && !name.endsWith('.tests.json');
}

/**
 * Recursively collect descriptor files under a directory, skipping the test
 * fixtures and the auditor attestations.
 */
function collectDescriptors(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      collectDescriptors(full, out);
    } else if (entry.isFile() && isDescriptorBasename(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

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

  const descriptors = collectDescriptors(path.join(repoRoot, 'registry'), [])
    .map(rel)
    .sort();
  const descriptorSet = new Set(descriptors);

  const affected = new Set();
  const changedShared = [];

  for (const file of changed) {
    if (!file.endsWith('.json')) continue;
    if (/(^|\/)tests\//.test(file)) continue; // legacy tests/ fixtures — not covered here
    const testMatch = file.match(/^(.*)\/testsv2\/([^/]+)\.tests\.json$/);
    if (testMatch) {
      const descriptor = `${testMatch[1]}/${testMatch[2]}.json`;
      if (descriptorSet.has(descriptor)) affected.add(descriptor);
      continue;
    }
    if (file.endsWith('.tests.json')) continue;
    if (descriptorSet.has(file)) {
      affected.add(file);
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

  // A changed template that no descriptor includes. The closures are those
  // of every registry descriptor, the affected ones included.
  const changedTemplates = changedShared.filter(
    (f) => /^ercs\/[^/]+$/.test(f) && isDescriptorBasename(path.posix.basename(f)) && fs.existsSync(path.join(repoRoot, f))
  );
  const templates = [];
  if (changedTemplates.length > 0) {
    const included = new Set();
    for (const descriptor of descriptors) {
      for (const f of includeClosure(path.join(repoRoot, descriptor))) included.add(f);
    }
    templates.push(...changedTemplates.filter((f) => !included.has(f)).sort());
  }

  const affectedSorted = [...affected].sort();
  const matrix = [];
  const missingTests = [];
  const changes = {};
  for (const descriptor of affectedSorted) {
    const descriptorName = path.posix.basename(descriptor, '.json');
    const testFile = `${path.posix.dirname(descriptor)}/testsv2/${descriptorName}.tests.json`;
    changes[descriptor] = {
      descriptor: kind(descriptor),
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
      test_file: testFile,
      entity: descriptor.split('/')[1],
      descriptor_name: descriptorName,
    });
  }

  process.stdout.write(
    JSON.stringify({
      affected_descriptors: affectedSorted,
      matrix,
      missing_tests: missingTests,
      changes,
      templates,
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
