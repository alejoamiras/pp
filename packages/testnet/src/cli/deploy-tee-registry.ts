// deploy-tee-registry <deployment file> --ledger <file> [--rehearse-fork <url>]
// Deploys a standalone TeeRegistry with the deployer's key, in three creations from the committed forge build:
// CertManager, NitroValidator over it, and TeeRegistry over both, pinning the PCR0 HEAD's enclave/measurements.json
// records, the file's Aztec registry and rollup version, and expected.teeL2Recipient. All three carry gas past EIP-7825's 2^24
// under EIP-8037's state reservoir; an endpoint that refuses their gas limit stops the run, retrying nothing.
// Writes the candidate `tee` section to its run dir. Before the key read it refuses a file with a bridge or a tee
// section, a PCR0 other than the measured or a TEST-ONLY one, a build off creation-codes.json, an Aztec registry
// naming another rollup or Inbox than the file, and, once it holds the ledger's lock, a ledger holding an earlier
// deploy-tee-registry run's reserve; before each send the shared loop's checks, and each simulated creation's runtime
// against runtime-pins.json.
import { committedPcr0 } from "../tee-pins"
import { main } from "./common"
import { deployTeeRegistry } from "./deploy-tee-registry-run"

await main(() => deployTeeRegistry(process.argv.slice(2), committedPcr0(), process.env))
