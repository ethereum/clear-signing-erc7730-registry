/**
 * Checks of one EAS off-chain attestation file (ERC-8176 schema).
 *
 * The registry-model.js file reads the attestation. This file checks that the
 * content can be trusted: the signature, the EAS domain, the schema and the
 * UID. The index publishes the UID for the revocation check, so a wrong UID
 * would point a wallet to the wrong revocation record.
 */

const { encodePacked, keccak256, recoverTypedDataAddress, toHex } = require('viem');
const { EAS_CHAIN_ID, EAS_CONTRACT, EAS_DOMAIN_NAME, EAS_SCHEMA_UID } = require('./registry-model.js');

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** UID of an EAS off-chain attestation of version 2, as the EAS SDK calculates it. */
function offchainUid(message) {
  return keccak256(
    encodePacked(
      ['uint16', 'bytes', 'address', 'address', 'uint64', 'uint64', 'bool', 'bytes32', 'bytes', 'bytes32', 'uint32'],
      [
        message.version,
        toHex(message.schema),
        message.recipient,
        ZERO_ADDRESS,
        BigInt(message.time),
        BigInt(message.expirationTime),
        message.revocable,
        message.refUID,
        message.data,
        message.salt,
        0,
      ],
    ),
  );
}

// The types of an EAS off-chain attestation, version 2. The types in the
// file are not used, or the file could leave fields out of the signature.
const ATTEST_TYPES = {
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

/** Returns the problems of one attestation as a list of messages. */
async function verifyAttestation(attestation) {
  try {
    return await findProblems(attestation);
  } catch (error) {
    return [`The file is not a valid EAS off-chain attestation: ${error.message}`];
  }
}

async function findProblems(attestation) {
  const problems = [];
  const { sig, signer } = attestation.content;
  const { domain, message } = sig;

  if (
    domain?.name !== EAS_DOMAIN_NAME ||
    Number(domain?.chainId) !== EAS_CHAIN_ID ||
    domain?.verifyingContract?.toLowerCase() !== EAS_CONTRACT
  ) {
    problems.push('The EIP-712 domain is not the EAS contract on Ethereum mainnet.');
  }
  if (message.schema?.toLowerCase() !== EAS_SCHEMA_UID) {
    problems.push(`The schema is not the ERC-8176 schema ${EAS_SCHEMA_UID}.`);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(message.data)) {
    problems.push('The signed data is not one 32-byte descriptor hash.');
  }
  if (problems.length) return problems;

  try {
    if (Number(message.version) !== 2) throw new Error(`unsupported attestation version ${message.version}`);
    const recovered = await recoverTypedDataAddress({
      domain: { ...domain, chainId: Number(domain.chainId) },
      types: ATTEST_TYPES,
      primaryType: 'Attest',
      message: { ...message, time: BigInt(message.time), expirationTime: BigInt(message.expirationTime) },
      signature: { r: sig.signature.r, s: sig.signature.s, v: BigInt(sig.signature.v) },
    });
    if (recovered.toLowerCase() !== signer.toLowerCase()) {
      problems.push(`The signature is from ${recovered}, but the file names the signer ${signer}.`);
    }
    if (offchainUid(message).toLowerCase() !== sig.uid.toLowerCase()) {
      problems.push('The UID does not agree with the signed message.');
    }
  } catch (error) {
    problems.push(`The signature cannot be verified: ${error.shortMessage ?? error.message}`);
  }

  if (attestation.attester !== signer.toLowerCase()) {
    problems.push(`The file name has the attester ${attestation.attester}, but the signer is ${signer}.`);
  }
  if (Number(attestation.chainId) !== EAS_CHAIN_ID) {
    problems.push('The attester part of the file name must start with eip155-1-.');
  }
  return problems;
}

module.exports = { offchainUid, verifyAttestation };
