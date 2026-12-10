/**
 * Tests for the v2 index and the history rules, on small registries that
 * each test builds in a temporary folder.
 *
 * Run: node --test tools/scripts/tests/
 */

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { afterEach, test } = require('node:test');
const { privateKeyToAccount } = require('viem/accounts');
const model = require('../lib/registry-model.js');
const { checkHistory, requiredHistory, writeHistoryFile } = require('../lib/history.js');
const { offchainUid, verifyAttestation } = require('../lib/attestation.js');

// A well-known test key. It protects nothing.
const AUDITOR = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const TOKEN = '0x1111111111111111111111111111111111111111';
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function descriptor({ major = 2, intent = 'Send', deployments = [{ chainId: 1, address: TOKEN }] } = {}) {
  return {
    $schema: `../../specs/erc7730-v${major}.schema.json`,
    context: { contract: { deployments } },
    metadata: { owner: 'Test' },
    display: { formats: { 'transfer(address to,uint256 value)': { intent, fields: [] } } },
  };
}

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

/** A new registry with one descriptor, registry/acme/calldata-token.json. */
function newRegistry(content = descriptor()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'index-v2-test-'));
  roots.push(root);
  write(root, 'registry/acme/calldata-token.json', content);
  return root;
}

function copy(root) {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'index-v2-test-'));
  roots.push(target);
  fs.cpSync(root, target, { recursive: true });
  return target;
}

async function attest(root, content, { legacyName = false, name = 'calldata-token' } = {}) {
  const hash = model.descriptorHash(content);
  const message = {
    version: 2,
    schema: model.EAS_SCHEMA_UID,
    recipient: '0x0000000000000000000000000000000000000000',
    time: '1785288536',
    expirationTime: '0',
    revocable: true,
    refUID: `0x${'00'.repeat(32)}`,
    data: hash,
    salt: `0x${'07'.repeat(32)}`,
  };
  const domain = { name: 'EAS Attestation', version: '0.26', chainId: '1', verifyingContract: model.EAS_CONTRACT };
  const types = {
    Attest: [
      { name: 'version', type: 'uint16' },
      { name: 'schema', type: 'bytes32' },
      { name: 'recipient', type: 'address' },
      { name: 'time', type: 'uint64' },
      { name: 'expirationTime', type: 'uint64' },
      { name: 'revocable', type: 'bool' },
      { name: 'refUID', type: 'bytes32' },
      { name: 'data', type: 'bytes' },
      { name: 'salt', type: 'bytes32' },
    ],
  };
  const signature = await AUDITOR.signTypedData({
    domain: { ...domain, chainId: 1 },
    types,
    primaryType: 'Attest',
    message: { ...message, time: 1785288536n, expirationTime: 0n },
  });
  const file = legacyName
    ? `registry/acme/sigs/${name}.eip155-1-${AUDITOR.address}.json`
    : `registry/acme/sigs/${model.attestationFileName(name, hash, AUDITOR.address)}`;
  write(root, file, {
    sig: {
      version: 2,
      uid: offchainUid(message),
      domain,
      primaryType: 'Attest',
      message,
      types,
      signature: { r: signature.slice(0, 66), s: `0x${signature.slice(66, 130)}`, v: parseInt(signature.slice(130), 16) },
    },
    signer: AUDITOR.address,
  });
  return { file, hash };
}

function messages(errors) {
  return errors.map((error) => `${error.file}: ${error.message}`).join('\n');
}

test('the descriptor hash follows RFC 8785: key order and formatting do not change it', () => {
  assert.equal(model.canonicalize({ b: [1, 'x', null], a: { d: true, c: 1.5 } }), '{"a":{"c":1.5,"d":true},"b":[1,"x",null]}');
  assert.equal(model.descriptorHash({ a: 1, b: 2 }), model.descriptorHash(JSON.parse('{ "b": 2,\n "a": 1 }')));
});

test('context keys: contract, factory, EIP-712 deployment and domain separator', () => {
  const typed = (eip712) => ({
    context: { eip712 },
    display: { formats: { 'Permit(address owner,uint256 value)': {} } },
  });
  const typeHash = model.keccak256Hex('Permit(address owner,uint256 value)');
  assert.deepEqual(model.contextKeys(descriptor()), [`contract:eip155:1:${TOKEN}`]);
  assert.deepEqual(
    model.contextKeys({
      context: {
        contract: {
          factory: {
            deployEvent: 'PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)',
            deployments: [{ chainId: 1, address: TOKEN }],
          },
        },
      },
    }),
    [`factory:eip155:1:${TOKEN}:0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118`],
  );
  assert.deepEqual(model.contextKeys(typed({ deployments: [{ chainId: 10, address: TOKEN.toUpperCase().replace('X', 'x') }] })), [
    `eip712.deployment:eip155:10:${TOKEN}:${typeHash}`,
  ]);
  assert.deepEqual(model.contextKeys(typed({ domainSeparator: '0xAB', deployments: [{ chainId: 1, address: TOKEN }] })), [
    `eip712.domainseparator:0xab:${typeHash}`,
  ]);
});

test('the index lists the editable file first, then the history files, and the attestations by attester', async () => {
  const old = descriptor({ intent: 'Old' });
  const root = newRegistry();
  const registry = model.loadRegistry(root);
  writeHistoryFile(root, registry, 'acme/calldata-token', model.descriptorHash(old), old);
  const { file, hash } = await attest(root, old);

  const { index, errors } = model.buildIndex(model.loadRegistry(root));
  assert.equal(messages(errors), '');
  assert.deepEqual(index.contexts, { [`contract:eip155:1:${TOKEN}`]: { descriptor: 'acme/calldata-token' } });
  const revisions = index.descriptors['acme/calldata-token'].revisions['2'];
  assert.deepEqual(
    revisions.map((revision) => revision.path),
    ['registry/acme/calldata-token.json', `history/acme/calldata-token.1.${hash}.json`],
  );
  assert.deepEqual(Object.keys(revisions[1].attestations), [AUDITOR.address.toLowerCase()]);
  assert.equal(revisions[1].attestations[AUDITOR.address.toLowerCase()].path, file);
  assert.deepEqual(revisions[0].attestations, {});
});

test('revisions for two schema MAJOR versions are in two lists', () => {
  const v1 = descriptor({ major: 1 });
  const root = newRegistry();
  writeHistoryFile(root, model.loadRegistry(root), 'acme/calldata-token', model.descriptorHash(v1), v1);
  const { index, errors } = model.buildIndex(model.loadRegistry(root));
  assert.equal(messages(errors), '');
  const { revisions } = index.descriptors['acme/calldata-token'];
  assert.deepEqual(Object.keys(revisions).sort(), ['1', '2']);
  assert.equal(revisions['2'][0].path, 'registry/acme/calldata-token.json');
  assert.match(revisions['1'][0].path, /^history\/acme\/calldata-token\.1\./);
});

test('a revert keeps the hash in the list one time, with the path of the editable file', () => {
  const root = newRegistry();
  const content = descriptor();
  writeHistoryFile(root, model.loadRegistry(root), 'acme/calldata-token', model.descriptorHash(content), content);
  const { index, errors } = model.buildIndex(model.loadRegistry(root));
  assert.equal(messages(errors), '');
  assert.deepEqual(
    index.descriptors['acme/calldata-token'].revisions['2'].map((revision) => revision.path),
    ['registry/acme/calldata-token.json'],
  );
});

test('two descriptors cannot supply one context key', () => {
  const root = newRegistry();
  write(root, 'registry/other/calldata-token.json', descriptor({ intent: 'Other' }));
  assert.match(messages(model.buildIndex(model.loadRegistry(root)).errors), /Each context key can have only one descriptor/);
});

test('a descriptor with a domainSeparator can have one deployment only', () => {
  const root = newRegistry({
    $schema: '../../specs/erc7730-v2.schema.json',
    context: { eip712: { domainSeparator: '0xab', deployments: [{ chainId: 1, address: TOKEN }, { chainId: 10, address: TOKEN }] } },
    display: { formats: { 'Permit(address owner)': {} } },
  });
  assert.match(messages(model.buildIndex(model.loadRegistry(root)).errors), /maximum of one deployment/);
});

test('a history file must have the hash of its content in its name and no includes', () => {
  const root = newRegistry();
  write(root, `history/acme/calldata-token.1.0x${'ab'.repeat(32)}.json`, descriptor({ intent: 'Old' }));
  write(root, 'history/acme/calldata-token.2.json', descriptor({ intent: 'Older' }));
  const text = messages(model.loadRegistry(root).errors);
  assert.match(text, /but the file name says/);
  assert.match(text, /The name of a history file must be/);
});

test('an attestation must sign the hash of a revision, and a changed signature is found', async () => {
  const root = newRegistry();
  await attest(root, descriptor({ intent: 'Never in the registry' }));
  const registry = model.loadRegistry(root);
  assert.match(messages(model.buildIndex(registry).errors), /no revision in the registry has this hash/);

  assert.deepEqual(await verifyAttestation(registry.attestations[0]), []);
  registry.attestations[0].content.sig.message.time = '1';
  assert.match((await verifyAttestation(registry.attestations[0])).join('\n'), /The signature is from/);
});

test('a change to an attested descriptor needs the history file of the old revision', async () => {
  const base = newRegistry();
  await attest(base, descriptor());
  const head = copy(base);
  write(head, 'registry/acme/calldata-token.json', descriptor({ intent: 'New' }));

  let result = checkHistory(model.loadRegistry(base), model.loadRegistry(head));
  assert.match(messages(result.errors), /the old revision .* must stay available because it has an attestation/);

  const before = model.loadRegistry(base);
  const [required] = requiredHistory(before, model.loadRegistry(head));
  writeHistoryFile(head, model.loadRegistry(head), required.id, required.hash, required.resolved);
  result = checkHistory(before, model.loadRegistry(head));
  assert.equal(messages(result.errors), '');
});

test('a change to a shared file is a change to the descriptors that include it', async () => {
  const base = newRegistry({ includes: 'common-token.json', context: { contract: { deployments: [{ chainId: 1, address: TOKEN }] } } });
  const { context, ...shared } = descriptor();
  write(base, 'registry/acme/common-token.json', shared);
  await attest(base, descriptor());
  const head = copy(base);
  write(head, 'registry/acme/common-token.json', { ...shared, metadata: { owner: 'Changed' } });
  assert.match(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(head)).errors), /must stay available/);
});

test('a change without an attestation needs no history file, but a new schema MAJOR does', () => {
  const base = newRegistry();
  const head = copy(base);
  write(head, 'registry/acme/calldata-token.json', descriptor({ intent: 'New' }));
  assert.equal(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(head)).errors), '');

  write(head, 'registry/acme/calldata-token.json', descriptor({ major: 3 }));
  assert.match(
    messages(checkHistory(model.loadRegistry(base), model.loadRegistry(head)).errors),
    /it is the last revision of schema MAJOR 2/,
  );
});

test('the content of a history file cannot change, and the file cannot be deleted', async () => {
  const old = descriptor({ intent: 'Old' });
  const base = newRegistry();
  const file = writeHistoryFile(base, model.loadRegistry(base), 'acme/calldata-token', model.descriptorHash(old), old);
  await attest(base, old);

  const changed = copy(base);
  write(changed, file, JSON.stringify(old));
  assert.match(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(changed)).errors), /This pull request changes it/);

  const deleted = copy(base);
  fs.rmSync(path.join(deleted, file));
  assert.match(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(deleted)).errors), /This pull request deletes the history file/);
});

test('a pull request cannot add a history file without a reason', () => {
  const base = newRegistry();
  const head = copy(base);
  const old = descriptor({ intent: 'Invented' });
  writeHistoryFile(head, model.loadRegistry(head), 'acme/calldata-token', model.descriptorHash(old), old);
  assert.match(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(head)).errors), /in three cases only/);
});

test('a history file gets the next number', async () => {
  const base = newRegistry();
  const head = copy(base);
  const old = descriptor({ intent: 'Old' });
  write(head, `history/acme/calldata-token.5.${model.descriptorHash(old)}.json`, old);
  await attest(head, old);
  assert.match(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(head)).errors), /The number 1 is missing/);
});

test('a late attestation can come with the history file of its revision', async () => {
  const base = newRegistry();
  const head = copy(base);
  const reviewed = descriptor({ intent: 'Reviewed, then replaced', deployments: [{ chainId: 1, address: TOKEN }, { chainId: 5, address: TOKEN }] });
  writeHistoryFile(head, model.loadRegistry(head), 'acme/calldata-token', model.descriptorHash(reviewed), reviewed);
  await attest(head, reviewed);
  const result = checkHistory(model.loadRegistry(base), model.loadRegistry(head));
  assert.equal(messages(result.errors), '');
  assert.deepEqual(result.fixFiles, []);
});

test('a correction for an old schema MAJOR is accepted and reported for the schema check', () => {
  const base = newRegistry(descriptor({ major: 3 }));
  const head = copy(base);
  const fix = descriptor({ major: 2, intent: 'Corrected' });
  const file = writeHistoryFile(head, model.loadRegistry(head), 'acme/calldata-token', model.descriptorHash(fix), fix);
  const result = checkHistory(model.loadRegistry(base), model.loadRegistry(head));
  assert.equal(messages(result.errors), '');
  assert.deepEqual(result.fixFiles, [file]);

  const outside = descriptor({ major: 2, deployments: [{ chainId: 5, address: TOKEN }] });
  writeHistoryFile(head, model.loadRegistry(head), 'acme/calldata-token', model.descriptorHash(outside), outside);
  assert.match(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(head)).errors), /can only have contexts of/);
});

test('an attestation file needs the hash start in its name, and the name must agree with the content', async () => {
  const base = newRegistry();
  const head = copy(base);
  await attest(head, descriptor(), { legacyName: true });
  assert.match(messages(model.buildIndex(model.loadRegistry(head)).errors), /The name of an attestation file must be/);

  const wrong = copy(base);
  await attest(wrong, descriptor(), { name: 'calldata-other' });
  assert.match(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(wrong)).errors), /its name must start with "calldata-token\."/);
});

test('a deleted descriptor takes its history and attestation files with it, and a rename keeps them', async () => {
  const old = descriptor({ intent: 'Old' });
  const base = newRegistry();
  const file = writeHistoryFile(base, model.loadRegistry(base), 'acme/calldata-token', model.descriptorHash(old), old);
  const attestation = await attest(base, old);

  const deleted = copy(base);
  fs.rmSync(path.join(deleted, 'registry/acme/calldata-token.json'));
  const text = messages(checkHistory(model.loadRegistry(base), model.loadRegistry(deleted)).errors);
  assert.match(text, /does not exist. A pull request that deletes a descriptor also deletes its history files/);

  const renamed = copy(base);
  fs.renameSync(path.join(renamed, 'registry/acme/calldata-token.json'), path.join(renamed, 'registry/acme/calldata-coin.json'));
  fs.renameSync(path.join(renamed, file), path.join(renamed, file.replace('calldata-token', 'calldata-coin')));
  fs.rmSync(path.join(renamed, attestation.file));
  await attest(renamed, old, { name: 'calldata-coin' });
  assert.equal(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(renamed)).errors), '');
});

test('a pull request cannot delete the attestation of a descriptor that stays', async () => {
  const base = newRegistry();
  const { file } = await attest(base, descriptor());
  const head = copy(base);
  fs.rmSync(path.join(head, file));
  assert.match(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(head)).errors), /deletes or changes the attestation/);
});

test('a rename with a change is a change, and the history numbers continue', async () => {
  const old = descriptor({ intent: 'Old' });
  const base = newRegistry();
  const file = writeHistoryFile(base, model.loadRegistry(base), 'acme/calldata-token', model.descriptorHash(old), old);
  await attest(base, old);
  const current = await attest(base, descriptor());

  const head = copy(base);
  fs.rmSync(path.join(head, 'registry/acme/calldata-token.json'));
  write(head, 'registry/acme/calldata-coin.json', descriptor({ intent: 'New' }));
  for (const sig of fs.readdirSync(path.join(head, 'registry/acme/sigs'))) {
    fs.renameSync(path.join(head, 'registry/acme/sigs', sig), path.join(head, 'registry/acme/sigs', sig.replace('calldata-token', 'calldata-coin')));
  }
  const before = model.loadRegistry(base);

  // The history file still has the old name, and the old revision is not saved.
  let text = messages(checkHistory(before, model.loadRegistry(head)).errors);
  assert.match(text, /a rename also renames them/);
  assert.match(text, /must stay available because it has an attestation/);

  fs.renameSync(path.join(head, file), path.join(head, file.replace('calldata-token', 'calldata-coin')));
  const [required] = requiredHistory(before, model.loadRegistry(head));
  assert.equal(required.id, 'acme/calldata-coin');
  const saved = writeHistoryFile(head, model.loadRegistry(head), required.id, required.hash, required.resolved);
  assert.match(saved, /calldata-coin\.2\./);
  assert.equal(current.hash, required.hash);
  assert.equal(messages(checkHistory(before, model.loadRegistry(head)).errors), '');
});

test('the history of a deleted descriptor cannot go to a different descriptor', () => {
  const old = descriptor({ intent: 'Old', deployments: [{ chainId: 5, address: TOKEN }] });
  const base = newRegistry();
  write(base, 'registry/acme/calldata-other.json', descriptor({ deployments: [{ chainId: 5, address: TOKEN }] }));
  const file = writeHistoryFile(base, model.loadRegistry(base), 'acme/calldata-other', model.descriptorHash(old), old);
  const head = copy(base);
  fs.rmSync(path.join(head, 'registry/acme/calldata-other.json'));
  fs.renameSync(path.join(head, file), path.join(head, file.replace('calldata-other', 'calldata-token')));
  assert.match(messages(checkHistory(model.loadRegistry(base), model.loadRegistry(head)).errors), /in three cases only/);
});

test('an attestation does not let a file for an old schema MAJOR skip the correction checks', async () => {
  const base = newRegistry(descriptor({ major: 3 }));
  const head = copy(base);
  const fix = descriptor({ major: 2, deployments: [{ chainId: 1, address: TOKEN }, { chainId: 5, address: TOKEN }] });
  const file = writeHistoryFile(head, model.loadRegistry(head), 'acme/calldata-token', model.descriptorHash(fix), fix);
  await attest(head, fix);
  const result = checkHistory(model.loadRegistry(base), model.loadRegistry(head));
  assert.match(messages(result.errors), /can only have contexts of/);
  assert.deepEqual(result.fixFiles, [file]);
});

test('a descriptor without a context key is an error', () => {
  const root = newRegistry({ $schema: '../../specs/erc7730-v2.schema.json', context: { eip712: {} }, display: { formats: { 'Permit(address owner)': {} } } });
  assert.match(messages(model.buildIndex(model.loadRegistry(root)).errors), /supplies no context key/);
});

test('a malformed attestation gives a message, and the types of the file are not used', async () => {
  const root = newRegistry();
  await attest(root, descriptor());
  const [attestation] = model.loadRegistry(root).attestations;

  attestation.content.sig.types = { Attest: [{ name: 'data', type: 'bytes' }] };
  assert.deepEqual(await verifyAttestation(attestation), []);

  attestation.content.sig.message.schema = 5;
  assert.match((await verifyAttestation(attestation)).join('\n'), /not a valid EAS off-chain attestation/);
});

test('an annotation cannot carry a workflow command from file content', () => {
  assert.equal(model.annotation('a,b.json', 'x\n::error::y 100%'), '::error file=a%2Cb.json,line=1::x%0A::error::y 100%25');
});

test('a late revision gets the number of its position, and the newer history files move up', async () => {
  const newer = descriptor({ intent: 'Newer' });
  const base = newRegistry();
  const file = writeHistoryFile(base, model.loadRegistry(base), 'acme/calldata-token', model.descriptorHash(newer), newer);
  await attest(base, newer);

  const head = copy(base);
  const older = descriptor({ intent: 'Older' });
  const added = writeHistoryFile(head, model.loadRegistry(head), 'acme/calldata-token', model.descriptorHash(older), older, 1);
  await attest(head, older);
  assert.match(added, /calldata-token\.1\./);
  assert.ok(fs.existsSync(path.join(head, file.replace('.1.', '.2.'))));
  assert.ok(!fs.existsSync(path.join(head, file)));

  const result = checkHistory(model.loadRegistry(base), model.loadRegistry(head));
  assert.equal(messages(result.errors), '');
  const { index } = model.buildIndex(model.loadRegistry(head));
  assert.deepEqual(
    index.descriptors['acme/calldata-token'].revisions['2'].map((revision) => revision.hash),
    [model.descriptorHash(descriptor()), model.descriptorHash(newer), model.descriptorHash(older)],
  );
});

test('the number of a history file cannot go down, and the order of the old files cannot change', async () => {
  const first = descriptor({ intent: 'First' });
  const second = descriptor({ intent: 'Second' });
  const base = newRegistry();
  const one = writeHistoryFile(base, model.loadRegistry(base), 'acme/calldata-token', model.descriptorHash(first), first);
  const two = writeHistoryFile(base, model.loadRegistry(base), 'acme/calldata-token', model.descriptorHash(second), second);
  await attest(base, first);

  const head = copy(base);
  fs.renameSync(path.join(head, one), path.join(head, one.replace('.1.', '.2.')));
  fs.renameSync(path.join(head, two), path.join(head, two.replace('.2.', '.1.')));
  const text = messages(checkHistory(model.loadRegistry(base), model.loadRegistry(head)).errors);
  assert.match(text, /can only go up/);
  assert.match(text, /The order of the history files/);
});
