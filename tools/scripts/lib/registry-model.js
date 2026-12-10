/**
 * Shared model of the registry for the v2 index: descriptors, history files
 * and attestations. generate-index.js builds index.v2.json from it, and the
 * history tools use it to compare two states of the repository.
 *
 * Every function takes the root folder of a repository tree, so the same code
 * reads the working tree and an extracted base commit.
 */

const fs = require('fs');
const path = require('path');
const { keccak_256 } = require('js-sha3');
const { toEventSelector } = require('viem');
const { resolveDescriptor } = require('../../../.github/scripts/resolve-erc7730-includes.js');

const INDEX_VERSION = 2;
const INDEX_FILE = 'index.v2.json';
const INDEX_FILES = ['index.calldata.json', 'index.eip712.json', INDEX_FILE];

/** EAS off-chain attestations with the ERC-8176 schema, on Ethereum mainnet. */
const EAS_SCHEMA_UID = '0xe023eef113c1670774801c34b377fdf612dd8a4d2fa92fe382e15bd91fafb5c2';
const EAS_DOMAIN_NAME = 'EAS Attestation';
const EAS_CHAIN_ID = 1;
const EAS_CONTRACT = '0xa1207f3bba224e2c9c3c6d5af63d0eb1582ce587';

const HASH_START_LENGTH = 8;
const HISTORY_NAME = /^(.+)\.([1-9][0-9]*)\.(0x[0-9a-f]{64})\.json$/;
const SIG_NAME = /^(.+?)(?:\.(0x[0-9a-f]{8}))?\.eip155-(\d+)-(0x[0-9a-fA-F]{40})\.json$/;
const DESCRIPTOR_NAME = /^(calldata|eip712)-.*\.json$/;
const EXCLUDED_DIRS = new Set(['tests', 'testsv2', 'sigs']);

function keccak256Hex(str) {
  return `0x${keccak_256(str)}`;
}

/**
 * RFC 8785 (JCS) serialization. JSON.stringify already gives the required
 * form for strings and numbers, and the default sort order of JavaScript is
 * the UTF-16 code unit order that the RFC asks for.
 */
function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
    .join(',')}}`;
}

/** ERC-8176 descriptor hash of a descriptor whose includes are resolved. */
function descriptorHash(resolved) {
  return keccak256Hex(canonicalize(resolved));
}

/** Schema MAJOR from the "$schema" key, which can be a path or a URL. */
function schemaMajor(descriptor) {
  const match = /erc7730-v(\d+)(?:\.\d+\.\d+)?(?:-[a-z0-9.]+)?\.schema\.json$/.exec(
    descriptor.$schema ?? '',
  );
  if (!match) throw new Error(`cannot read the schema MAJOR from "$schema": ${descriptor.$schema}`);
  return match[1];
}

function caip(chainId, address) {
  return `eip155:${chainId}:${String(address).trim().toLowerCase()}`;
}

/** topic0 of a deploy event, from its signature with or without names. */
function deployEventTopic(deployEvent) {
  return toEventSelector(deployEvent.replace(/^\s*event\s+/, ''));
}

/**
 * Context keys that a resolved descriptor supplies, sorted.
 *
 * An EIP-712 descriptor with a domainSeparator gets only the domain separator
 * key: it is the hash of the full domain, so it is the more exact key.
 */
function contextKeys(descriptor) {
  const keys = new Set();
  const context = descriptor.context ?? {};

  if (context.contract) {
    for (const { chainId, address } of context.contract.deployments ?? []) {
      if (chainId === undefined || !address) continue;
      keys.add(`contract:${caip(chainId, address)}`);
    }
    const factory = context.contract.factory;
    if (factory?.deployEvent) {
      const topic = deployEventTopic(factory.deployEvent);
      for (const { chainId, address } of factory.deployments ?? []) {
        if (chainId === undefined || !address) continue;
        keys.add(`factory:${caip(chainId, address)}:${topic}`);
      }
    }
  }

  if (context.eip712) {
    const typeHashes = Object.keys(descriptor.display?.formats ?? {})
      .filter((encodeType) => encodeType.indexOf('(') > 0)
      .map(keccak256Hex);
    const separator = context.eip712.domainSeparator;
    for (const typeHash of typeHashes) {
      if (separator) {
        keys.add(`eip712.domainseparator:${separator.toLowerCase()}:${typeHash}`);
        continue;
      }
      for (const { chainId, address } of context.eip712.deployments ?? []) {
        if (chainId === undefined || !address) continue;
        keys.add(`eip712.deployment:${caip(chainId, address)}:${typeHash}`);
      }
    }
  }

  return [...keys].sort();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listDir(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [];
}

/** Descriptor paths under registry/, relative to the root, sorted. */
function findDescriptors(root) {
  const found = [];
  const walk = (relDir) => {
    for (const entry of listDir(path.join(root, relDir))) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) walk(rel);
      } else if (DESCRIPTOR_NAME.test(entry.name) && !entry.name.endsWith('.tests.json')) {
        found.push(rel);
      }
    }
  };
  walk('registry');
  return found.sort();
}

/** "registry/1inch/calldata-X.json" -> "1inch/calldata-X" */
function descriptorId(descriptorPath) {
  return descriptorPath.replace(/^registry\//, '').replace(/\.json$/, '');
}

function historyPath(id, number, hash) {
  const [entity, ...rest] = id.split('/');
  return `history/${entity}/${rest.join('/')}.${number}.${hash}.json`;
}

/** History files under history/<entity>/, with the parts of their names. */
function findHistoryFiles(root) {
  const found = [];
  for (const entity of listDir(path.join(root, 'history'))) {
    if (!entity.isDirectory()) continue;
    for (const entry of listDir(path.join(root, 'history', entity.name))) {
      const file = `history/${entity.name}/${entry.name}`;
      const match = HISTORY_NAME.exec(entry.name);
      found.push(
        match
          ? { path: file, id: `${entity.name}/${match[1]}`, number: Number(match[2]), hash: match[3] }
          : { path: file, invalidName: true },
      );
    }
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

/** Attestation files under registry/<entity>/sigs/, with the parts of their names. */
function findAttestationFiles(root) {
  const found = [];
  for (const entity of listDir(path.join(root, 'registry'))) {
    if (!entity.isDirectory()) continue;
    for (const entry of listDir(path.join(root, 'registry', entity.name, 'sigs'))) {
      if (!entry.name.endsWith('.json')) continue;
      const file = `registry/${entity.name}/sigs/${entry.name}`;
      const match = SIG_NAME.exec(entry.name);
      found.push(
        match
          ? {
              path: file,
              entity: entity.name,
              name: match[1],
              hashStart: match[2],
              chainId: match[3],
              attester: match[4].toLowerCase(),
            }
          : { path: file, entity: entity.name, invalidName: true },
      );
    }
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

/** One GitHub error annotation. File content cannot add workflow commands. */
function annotation(file, message) {
  const data = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const property = (text) => data(text).replace(/:/g, '%3A').replace(/,/g, '%2C');
  return `::error file=${property(file)},line=1::${data(message)}`;
}

function attestationFileName(name, hash, attester) {
  return `${name}.${hash.slice(0, 2 + HASH_START_LENGTH)}.eip155-${EAS_CHAIN_ID}-${attester}.json`;
}

/**
 * Reads the whole registry state below one root.
 *
 * A problem with one file goes into `errors` and the file is left out, so one
 * call reports every problem and the callers decide what is fatal.
 */
function loadRegistry(root) {
  const errors = [];
  const descriptors = new Map();

  for (const descriptorPath of findDescriptors(root)) {
    try {
      const resolved = resolveDescriptor(path.join(root, descriptorPath));
      descriptors.set(descriptorId(descriptorPath), {
        id: descriptorId(descriptorPath),
        path: descriptorPath,
        hash: descriptorHash(resolved),
        major: schemaMajor(resolved),
        contexts: contextKeys(resolved),
        resolved,
      });
    } catch (error) {
      errors.push({ file: descriptorPath, message: error.message });
    }
  }

  const history = [];
  for (const entry of findHistoryFiles(root)) {
    if (entry.invalidName) {
      errors.push({
        file: entry.path,
        message: 'The name of a history file must be <descriptor name>.<number>.<descriptor hash>.json.',
      });
      continue;
    }
    try {
      const content = readJson(path.join(root, entry.path));
      if (content.includes !== undefined) {
        throw new Error('A history file must be fully resolved, but this file has an "includes" key.');
      }
      const hash = descriptorHash(content);
      if (hash !== entry.hash) {
        throw new Error(`The content has the descriptor hash ${hash}, but the file name says ${entry.hash}.`);
      }
      history.push({ ...entry, major: schemaMajor(content), contexts: contextKeys(content) });
    } catch (error) {
      errors.push({ file: entry.path, message: error.message });
    }
  }

  const attestations = [];
  for (const entry of findAttestationFiles(root)) {
    if (entry.invalidName || !entry.hashStart) {
      errors.push({
        file: entry.path,
        message:
          'The name of an attestation file must be <descriptor name>.<hash start>.eip155-1-<attester>.json.',
      });
      // A name without the hash start is the old scheme. The file is still
      // loaded, so a comparison with an old commit sees its attestation.
      if (entry.invalidName) continue;
    }
    try {
      const content = readJson(path.join(root, entry.path));
      const message = content.sig?.message;
      if (!message?.data || !content.sig?.uid || !content.signer) {
        throw new Error('The file is not an EAS off-chain attestation: sig.message.data, sig.uid or signer is missing.');
      }
      attestations.push({
        ...entry,
        hash: message.data.toLowerCase(),
        uid: content.sig.uid.toLowerCase(),
        signer: content.signer.toLowerCase(),
        content,
      });
    } catch (error) {
      errors.push({ file: entry.path, message: error.message });
    }
  }

  return { root, descriptors, history, attestations, errors };
}

/** Highest history number of a descriptor, 0 if it has no history file. */
function lastHistoryNumber(registry, id) {
  return registry.history.filter((h) => h.id === id).reduce((max, h) => Math.max(max, h.number), 0);
}

/**
 * Builds index.v2.json from a loaded registry.
 *
 * The result depends only on the files below the root: the editable
 * descriptors, the history files and the attestation files.
 */
function buildIndex(registry) {
  const errors = [...registry.errors];
  const contexts = {};
  const groups = {};
  const revisionsByHash = new Map();

  const addRevision = (id, major, hash, file) => {
    const revision = { hash, path: file, attestations: {} };
    ((groups[id] ??= { revisions: {} }).revisions[major] ??= []).push(revision);
    revisionsByHash.set(hash, { revision, id });
  };

  for (const descriptor of registry.descriptors.values()) {
    // The contexts of a group come from the newest revision only.
    for (const key of descriptor.contexts) {
      const other = contexts[key];
      if (other && other.descriptor !== descriptor.id) {
        errors.push({
          file: descriptor.path,
          message:
            `The context key ${key} is also supplied by registry/${other.descriptor}.json. ` +
            'Each context key can have only one descriptor.',
        });
        continue;
      }
      contexts[key] = { descriptor: descriptor.id };
    }

    const separator = descriptor.resolved.context?.eip712?.domainSeparator;
    const deployments = descriptor.resolved.context?.eip712?.deployments ?? [];
    if (separator && deployments.length > 1) {
      errors.push({
        file: descriptor.path,
        message:
          'A descriptor with a "domainSeparator" can have a maximum of one deployment. ' +
          'One separator is the hash of one domain, so a second deployment can never match.',
      });
    }

    addRevision(descriptor.id, descriptor.major, descriptor.hash, descriptor.path);
    if (!descriptor.contexts.length) {
      errors.push({
        file: descriptor.path,
        message:
          'The descriptor supplies no context key, so the index cannot point to it. A calldata descriptor needs a deployment or a factory. ' +
          'An EIP-712 descriptor needs a deployment or a domainSeparator, and format keys that are full encodeType strings.',
      });
    }
  }

  // History files follow the editable file, with the highest number first.
  const byNumberDescending = [...registry.history].sort(
    (a, b) => a.id.localeCompare(b.id) || b.number - a.number,
  );
  const numbers = new Set();
  for (const entry of byNumberDescending) {
    const descriptor = registry.descriptors.get(entry.id);
    if (!descriptor) {
      errors.push({
        file: entry.path,
        message:
          `The descriptor registry/${entry.id}.json does not exist. A pull request that deletes a ` +
          'descriptor also deletes its history files, and a rename also renames them.',
      });
      continue;
    }
    if (numbers.has(`${entry.id}#${entry.number}`)) {
      errors.push({ file: entry.path, message: `The number ${entry.number} is used by two history files of this descriptor.` });
      continue;
    }
    numbers.add(`${entry.id}#${entry.number}`);

    const known = revisionsByHash.get(entry.hash);
    if (known) {
      // A revert: the editable file has this content again. The hash stays in
      // the list one time, with the path of the editable file.
      if (known.id === entry.id && known.revision.path === descriptor.path) continue;
      errors.push({ file: entry.path, message: `The descriptor hash ${entry.hash} is also the hash of ${known.revision.path}.` });
      continue;
    }
    addRevision(entry.id, entry.major, entry.hash, entry.path);
  }

  for (const attestation of registry.attestations) {
    const known = revisionsByHash.get(attestation.hash);
    if (!known) {
      errors.push({
        file: attestation.path,
        message:
          `The attestation signs the descriptor hash ${attestation.hash}, but no revision in the registry has ` +
          'this hash. If the descriptor changed after the review, add the history file of the reviewed ' +
          'revision with tools/scripts/save-history.js.',
      });
      continue;
    }
    if (known.revision.attestations[attestation.signer]) {
      errors.push({
        file: attestation.path,
        message:
          `The attester ${attestation.signer} already has the attestation ` +
          `${known.revision.attestations[attestation.signer].path} for this descriptor hash.`,
      });
      continue;
    }
    known.revision.attestations[attestation.signer] = { uid: attestation.uid, path: attestation.path };
    attestation.descriptorId = known.id;

    // The name is for people. The hash in the signed data makes the bond, so
    // a wrong name would mislead a reader of the sigs/ folder.
    const expectedName = known.id.split('/').slice(1).join('/');
    if (attestation.entity !== known.id.split('/')[0] || attestation.name !== expectedName) {
      errors.push({
        file: attestation.path,
        message: `The attestation is for registry/${known.id}.json, so it must be in the sigs/ folder of that descriptor and its name must start with "${expectedName}.".`,
      });
    }
    if (attestation.hashStart && !attestation.hash.startsWith(attestation.hashStart)) {
      errors.push({
        file: attestation.path,
        message: `The file name has the hash start ${attestation.hashStart}, but the signed descriptor hash is ${attestation.hash}.`,
      });
    }
  }

  const sortKeys = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
  const descriptors = {};
  for (const id of Object.keys(groups).sort()) {
    const revisions = {};
    // A JSON object has no key order. A wallet reads the list of its MAJOR.
    for (const major of Object.keys(groups[id].revisions).sort((a, b) => Number(a) - Number(b))) {
      revisions[major] = groups[id].revisions[major].map((revision) => ({
        ...revision,
        attestations: sortKeys(revision.attestations),
      }));
    }
    descriptors[id] = { revisions };
  }

  return {
    index: { indexVersion: INDEX_VERSION, contexts: sortKeys(contexts), descriptors },
    errors,
  };
}

module.exports = {
  annotation,
  EAS_CHAIN_ID,
  EAS_CONTRACT,
  EAS_DOMAIN_NAME,
  EAS_SCHEMA_UID,
  HASH_START_LENGTH,
  INDEX_FILE,
  INDEX_FILES,
  attestationFileName,
  buildIndex,
  canonicalize,
  contextKeys,
  descriptorHash,
  descriptorId,
  findDescriptors,
  historyPath,
  keccak256Hex,
  lastHistoryNumber,
  loadRegistry,
  schemaMajor,
};
