# ERC-7730 (Clear Signing Metadata) Registry

The objective of ERC-7730 is to establish a standardized method for clear signing contracts and messages on EVM chains, by offering metadata formatting that complements ABIs and message types. To learn more about the ERC-7730 standard, available tooling and adoption, visit [Clearsigning.org](https://clearsigning.org).

This repository maintains records of past and current metadata files in the `registry` directory.

## Registry structure

```
README.md                                    # top-level README file with submission process
index.v2.json                                # index of all revisions and attestations (see "Index files")
specs/                                       # see specs/README.md
  erc-7730.md                                # most advanced version of the spec but reference should be the ERC
  erc7730-v*.schema.json                     # every descriptor schema published upstream (synced weekly):
                                             #   erc7730-v2.schema.json is the latest released version,
                                             #   erc7730-v1.schema.json the legacy one; exact versions
                                             #   (erc7730-v2.0.0), release candidates (-rc.N) and the
                                             #   in-development draft (-next) can also appear here.
                                             #   A descriptor names an exact version
  erc7730-tests.schema.json                  # legacy json schema for test files (tests/)
  erc7730-tests-v2.schema.json               # json schema for test files (testsv2/)
registry/
  $entity_name/                              # official entity name submitting metadata information
    calldata-$contractName1.1.0x$hash.json   # metadata for contract $contractName1, including the contract version in name
    calldata-$contractName1.2.0x$hash.json   # a newer revision of the same descriptor (see "File names and revisions")
    eip712-$messageName.1.0x$hash.json       # metadata for EIP712 message $messageName
    common-$sharedDefinition.1.json          # common definitions shared between descriptors
    testsv2/
       calldata-$contractName1.tests.json    # test cases for the newest revision of calldata-$contractName1
       eip712-$messageName.tests.json
    tests/                                   # legacy test cases
       calldata-$contractName1.tests.json
    sigs/                                    # auditor attestations (see auditors/README.md)
       calldata-$contractName1.0x$hashStart.eip155-1-0x$auditorAddress.json
ercs/
  calldata-erc20-tokens.1.json               # standard ERC token metadata files
  calldata-erc721-nfts.1.json
  eip712-erc2612-permit.1.json
  ...
```

The check "File names follow the registry layout" fails a pull request that breaks one of these rules:

- A file or folder name has only the characters `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`.
- No two paths differ only in letter case. The default file systems of macOS and Windows ignore letter case, so a clone there can hold only one of the two.
- The name of an entity folder has only `a-z`, `0-9` and `-`.
- No file is directly in `registry/`.
- An entity folder has only the files above and the subfolders `tests/`, `testsv2/` and `sigs/`. These subfolders have no folders in them.
- A descriptor file, a `common-*` file and a file in `ercs/` have a number in their names. A descriptor file also has the descriptor hash. See [File names and revisions](#file-names-and-revisions).
- A file in `tests/` or `testsv2/` has the name of its descriptor without the number and the hash, followed by `.tests.json`. A file in `sigs/` has the same descriptor name, followed by `.<hashstart>.eip155-<chainId>-0x<address>.json`. `<hashstart>` is `0x` and the first 8 hex characters of the signed descriptor hash. The descriptor must exist, so rename or delete these files together with their descriptor.

### File names and revisions

| File | Name |
|------|------|
| Descriptor | `registry/$entity_name/$descriptorName.$number.$descriptorHash.json` |
| Common file | `registry/$entity_name/common-$name.$number.json` |
| ERC file | `ercs/$name.$number.json` |

**You do not write the numbers and the hashes yourself.** Add a file without them (`registry/$entity_name/calldata-$contractName.json`), or edit a file in place. Then run the script before you commit:

```bash
npm ci
node tools/scripts/update-revisions.js
```

The script compares your files with `master` and gives them their names. If you change the files again, run it again. CI checks the result.

**Descriptors.** The hash in the name is the ERC-8176 descriptor hash: the keccak256 hash of the [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) form of the descriptor with its `includes` resolved. The file with the highest number in the highest schema major version is the newest revision. The linter and the tests read only the newest revision.

- **A usual change.** The file gets a new hash and keeps its number. The old content is only in the git history.
- **The old file must stay** if an auditor attested it, or if it is the last revision for its schema major version and your change goes to a new one. Then your change goes to a new file with the next number. The content of an old revision never changes.
- **A revert to an old revision.** That file becomes the newest revision again. It gets the next number if a file with a higher number stays.
- **You attest a revision that was replaced after your review.** Run `node tools/scripts/update-revisions.js --restore <commit> registry/$entity_name/$descriptorName.json` with the commit that you reviewed, and add the result to the pull request with your attestation. The numbers follow the age of the revisions: the file gets the number below the newest revision, and the newer files move up by one. If the revision is older than other old revisions, add `--number <n>` with the number of the oldest file that is newer than your revision. CI compares the file with the git history of `master`.
- **An old schema major version needs a correction.** Run `node tools/scripts/update-revisions.js --fix <file> registry/$entity_name/$descriptorName.json`. The correction gets the next number and becomes the newest revision of that major version. It can have only contexts that the newest revision also has.
- **You rename or delete a descriptor.** Rename or delete all its files, also in `tests/`, `testsv2/` and `sigs/`.

**Included files.** The `includes` key of a descriptor, a common file or an ERC file can name only two types of file: a `common-*.json` file in an entity folder, or a file in `ercs/`. It cannot name a `calldata-*` or `eip712-*` file in `registry/`. It names an exact number, for example `"includes": "common-Safe.1.json"`. The content of a numbered file never changes, because old revisions can include it. A change is a new file with the next number. The descriptors that include the old file do not change, until a pull request changes their `includes` key. To change an included file, edit it in place and run the script. With `--move-includers`, the script also moves each descriptor that includes the file to the new number. You can delete a version that no file includes, but not the highest number while lower numbers stay.

## Submission Process

- Submit the files through a pull request to this registry repository.
- See https://ethereum.org/developers/tutorials/clear-signing.

## Pull Request content requirements

- Each PR modifies **only one entity**, meaning it affects only one sub-folder within the top-level `registry` directory.
- Each entity folder includes **at least one file that is compatible with ERC-7730**, located at the root of the entity's folder.
- All ERC-7730 compatible files are prefixed with either `calldata` for smart contracts or `eip712` for EIP-712 messages.
- All ERC-7730 compatible files are correctly validated against the schema file that they name, also after their `includes` are resolved.
- The `$schema` key of each ERC-7730 file names the schema file of an exact version by a relative path: `"$schema": "../../specs/erc7730-v2.0.0.schema.json"`. Do not use `erc7730-v2.schema.json`, because its content changes with each release. Do not use a URL, even the one in the examples of the ERC. CI rejects both, and a path that does not resolve to a file under `specs/`.
- Do not use the `calldata` or `eip712` prefixes for common files which are included by the ERC-7730 files and placed at the top level of the entity folder. Name them `common-*.json` instead. The `includes` key can name only these files and the files in `ercs/`.
- Run `node tools/scripts/update-revisions.js` before you commit. It gives the files their names. See [File names and revisions](#file-names-and-revisions).
- Each descriptor added or changed is accompanied by a test file so descriptors can be verified against the formatter implementations. For a calldata descriptor, the test file has at least one test case for every function in `display.formats`: CI derives the selector of each format and looks for it in the calldata of the test cases. See [Reference test cases](#reference-test-cases).
- If you change a descriptor that has an attestation, the attested file stays and your change is a new file. The script does this. Do not delete the attestation.
- A calldata descriptor covers the standard functions of its contract: it has a format for each function of the matching `ercs/` file (ERC-20, ERC-4626 with `calldata-erc4626-erc20-vaults.*.json`, ERC-721, ERC-7540), preferably through an include of that file, directly or through a `common-*.json` file. The parameter names of the `ercs/` file can be different from those of the contract. If the descriptor cannot include the file, because `includes` takes one file, write the formats in the descriptor. A token with an ERC-2612 permit also gets an `eip712-*.json` file that includes `ercs/eip712-erc2612-permit.*.json`. The same applies to the verifying contract of an `eip712-*.json` descriptor: a contract with a permit gets the Permit format, and a vault gets a calldata descriptor. Do not submit a descriptor for a plain ERC-20 or ERC-721 token: wallets build it on the fly ([sourcifyeth/clear-signing#16](https://github.com/sourcifyeth/clear-signing/issues/16)). CI checks the coverage against the verified ABI and warns about a plain token.

Reviewers check each PR against the [review guidelines](docs/REVIEWING.md).

## How to validate

The `erc7730` Python package is available for validating and formatting ERC-7730 descriptors. This repository uses the [sourcifyeth/python-erc7730](https://github.com/sourcifyeth/python-erc7730) fork, pinned in `.github/requirements.txt`:

```bash
# Install the erc7730 package (requires Python 3.12+)
pip install -r .github/requirements.txt

# Validate all files of a descriptor
erc7730 lint registry/uniswap/calldata-UniswapV3Router02.*.json

# Validate the newest revision of all descriptors
erc7730 lint $(node .github/scripts/descriptor-files.js)

# Check the "$schema" key of each file and validate each file against the schema it names, like CI does
# (needs jq and check-jsonschema: pip install -r .github/requirements-schema.txt)
.github/scripts/validate-json-schemas.sh registry/<entity>/*.json registry/<entity>/testsv2/*.json

# Format all descriptors
erc7730 format

# Generate a new descriptor from Sourcify
erc7730 generate --address 0xContractAddress --chain-id 1 --owner "Entity Name" --url "https://entity.url"

# Give new and changed files their number and their hash
node tools/scripts/update-revisions.js
```

### Optional: using uv instead of pip

If you have [uv](https://docs.astral.sh/uv/) installed, you can skip the install step and run `erc7730` ad-hoc with `uvx`:

```bash
# Run any erc7730 command without installing it first
uvx --from "$(cat .github/requirements.txt)" erc7730 lint registry/uniswap/calldata-UniswapV3Router02.*.json
uvx --from "$(cat .github/requirements.txt)" erc7730 format
```

Or install it as a persistent uv-managed tool:

```bash
uv tool install "$(cat .github/requirements.txt)"
erc7730 lint registry/uniswap/calldata-UniswapV3Router02.*.json
```

For more information about the ERC-7730 tools, visit the [sourcifyeth/python-erc7730](https://github.com/sourcifyeth/python-erc7730) repository.

## Reference test cases

You can add reference test cases for your ERC-7730 descriptors. These test cases provide sample transactions and messages that wallet vendors can use to verify their implementations against the descriptor.

### Test file format

Test files should be placed in a `testsv2/` folder within your entity directory and named `<descriptor-name>.tests.json` — one fixture file per descriptor. The tests apply to the newest revision of the descriptor, so the file name and the `descriptor` key have no number and no hash. They stay the same when the descriptor changes. The file declares the descriptor under test, an optional `dataProvider` block with mock token metadata and address-name lookups (so tests don't need network access), and an array of test cases. Each test case's `description` must be unique within the file; runners use it as the join key to match rendered output back to its expected block.

**Calldata test file example** (`calldata-MyContract.tests.json`):

```json
{
  "$schema": "../../../specs/erc7730-tests-v2.schema.json",
  "descriptor": "../calldata-MyContract.json",
  "dataProvider": {
    "tokens": {
      "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": { "symbol": "USDC", "decimals": 6, "name": "USD Coin" }
    },
    "addressNames": {
      "0x1234567890123456789012345678901234567890": "Treasury"
    },
    "ensNames": {
      "0xabcdef0123456789abcdef0123456789abcdef01": "alice.eth"
    }
  },
  "tests": [
    {
      "description": "Approve 100 USDC for Treasury",
      "rawTx": "0x02f8b0...",
      "txHash": "0x1234...abcd",
      "expected": {
        "intent": "Approve",
        "owner": "MyProtocol",
        "fields": [
          { "label": "Spender", "value": "Treasury" },
          { "label": "Amount", "value": "100 USDC" }
        ]
      }
    }
  ]
}
```

**EIP-712 test file example** (`eip712-MyMessage.tests.json`):

```json
{
  "$schema": "../../../specs/erc7730-tests-v2.schema.json",
  "descriptor": "../eip712-MyMessage.json",
  "tests": [
    {
      "description": "Permit 100 USDC",
      "data": {
        "types": { ... },
        "primaryType": "Permit",
        "domain": { ... },
        "message": { ... }
      },
      "expected": {
        "intent": "Permit",
        "owner": "MyProtocol",
        "fields": [
          { "label": "Spender", "value": "0x1234..." },
          { "label": "Amount", "value": "100 USDC" }
        ]
      }
    }
  ]
}
```

### Run the tests locally

The runners read the path in the `descriptor` key. Write a copy of the registry that has the newest revision of each descriptor at that path, and give the runner a test file of this copy:

```bash
node .github/scripts/descriptor-files.js --test-tree /tmp/test-tree
```

See [the runner documentation](.github/test-runner-docs/README.md) for the runners.

### Test fields

#### For calldata tests (`calldata-*.tests.json`)

| Field | Required | Description |
|-------|----------|-------------|
| `description` | Yes | Human-readable test identifier — used to match runner results back to this case. **Must be unique within the test file.** |
| `rawTx` | Yes | The raw **unsigned** transaction (hex string, 0x-prefixed). Runners don't verify signatures, so fixtures stay simpler and reproducible by leaving the v/r/s off |
| `from` | No | Checksummed signer address. Only set when the descriptor references the signer via `@.from`; otherwise omit |
| `txHash` | No | Transaction hash for reference (e.g., link to Etherscan) |
| `expected` | Yes | Expected rendered output: `{ intent, interpolatedIntent?, owner, fields }`. Field values are strings, or nested `{ intent, owner, fields }` objects for calldata formatters |

#### For EIP-712 tests (`eip712-*.tests.json`)

| Field | Required | Description |
|-------|----------|-------------|
| `description` | Yes | Human-readable test identifier — used to match runner results back to this case. **Must be unique within the test file.** |
| `data` | Yes | Complete EIP-712 typed data object (with `types`, `primaryType`, `domain`, `message`) |
| `expected` | Yes | Expected rendered output: `{ intent, interpolatedIntent?, owner, fields }` |

#### The `expected` block

| Field | Required | Description |
|-------|----------|-------------|
| `intent` | Yes | The action label shown to the user (e.g. `"Approve"`, `"Swap"`). For descriptors with a templated intent, this is the un-interpolated literal form |
| `interpolatedIntent` | No | The fully-rendered interpolatedIntent string after substituting template placeholders against the formatted fields (e.g. `"Swap 100 USDC for DAI"`). Omit when the descriptor has no interpolatedIntent |
| `owner` | Yes | The descriptor owner shown to the user (e.g. `"Aave DAO"`) |
| `fields` | Yes | Ordered array of `{ label, value }` entries — one entry per displayed field. `value` is the formatted string, or a nested `{ intent, owner, fields }` object for calldata-formatted fields |

### Best practices

1. **Include at least one test per function/message type** defined in your descriptor
2. **Use real transactions** when possible - they provide the most realistic test cases
3. **Add descriptive labels** to help reviewers understand what each test validates
4. **Test edge cases** like maximum values, zero values, and special addresses

## Index files

`index.v2.json` at the repository root lets wallets and libraries find the right descriptor for a transaction without downloading the whole registry. It lists the revisions of each descriptor and the auditor attestations under `sigs/`:

- `contexts` maps each context key to the ID of a descriptor. A context key is `contract:eip155:$chainId:$address` for a contract, `factory:eip155:$chainId:$factoryAddress:$deployEventTopic` for a factory, `eip712.deployment:eip155:$chainId:$address:$typeHash` for an EIP-712 message, or `eip712.domainseparator:$domainSeparator:$typeHash` for an EIP-712 descriptor with a `domainSeparator`. The type hash is the keccak256 hash of the `encodeType` string.
- `descriptors` maps each descriptor ID (`$entity_name/$descriptorName`) to its `revisions`, one list for each schema major version. The newest revision is first. Each revision has the ERC-8176 descriptor `hash`, the exact `schemaVersion`, the `path` of its file, and its `attestations`, keyed by attester address, each with the EAS `uid` and the `path` of the attestation file.

A wallet takes the first revision in the list that has an attestation of an attester it trusts, checks in EAS that the attestation is not revoked, and verifies the descriptor hash and the signature after the download. The path of a descriptor changes when the descriptor changes. If a path gives a 404 error, get the index again.

The index is **generated** from the files under `registry/` and `ercs/` — do not edit it by hand, and do not change it in a pull request. A CI job regenerates it on every change to `master`, so contributors do not need to update it. To regenerate locally, run `npm ci && npm run generate-index`.

### Deprecated index files

`index.calldata.json` and `index.eip712.json` are the old index files. They are deprecated and will be removed. They are still generated, so current integrations continue to work. Both are keyed by [CAIP-10](https://github.com/ChainAgnostic/CAIPs/blob/main/CAIPs/caip-10.md)-style `eip155:$chainId:$address` identifiers:

- `index.calldata.json` maps each identifier to the path of the descriptor for that contract.
- `index.eip712.json` maps each identifier to its EIP-712 primary types, and each primary type to the descriptors defining it. Every entry also carries the keccak256 hashes of the `encodeType` strings it covers, so consumers can pick the right descriptor when several define the same primary type for the same contract.

Move to `index.v2.json`. The old files point only to the newest revision of a descriptor and do not have the attestations. When a descriptor changes after an audit, a wallet that uses the old files gets a revision that no auditor attested, and it cannot find the attested one.

## Disclaimer

This repository is an open registry of community-contributed ERC-7730 descriptors and auditor attestations. Inclusion means only that a descriptor passed the registry's automated checks and basic review. It does not mean that the repository maintainers, or the Ethereum Foundation, have audited, approved or endorsed the descriptor, or verified that it accurately describes the effects of a transaction.

An auditor attestation is separate from repository review. A valid signature identifies the auditor and the exact descriptor version reviewed, but does not itself prove accuracy. Auditors are responsible for their reviews and attestations.

Wallets are responsible for the clear-signing information they show users. A wallet should use a descriptor only after verifying that it is covered by a valid, unrevoked attestation from an auditor the wallet has independently vetted, and that it applies to the relevant transaction. If those checks fail, the wallet should use a safe fallback rather than present the descriptor as verified.

Repository materials are provided as-is without warranties.
