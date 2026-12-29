// tee-register <deployment file> --attestation <dir> --ledger <file> [--rehearse-fork <url>]
// Registers an enclave's key on the TeeRegistry the file's portal binds, or on the file's standalone one (its tee
// section), with the deployer's key: stages each certificate CertManager has not cached, the attestation's hash and
// its COSE signature, then calls registerTee. Every read behind a send is on the file's send endpoint.
// <dir> holds the enclave's attestation.cose and rpc_result.json. Deploys nothing. Before any transaction is planned
// and before the key is read it refuses a cabundle of more than four certificates; before the key read, a PCR0 other
// than the one HEAD's enclave/measurements.json records or a TEST-ONLY one, a contract off its pin, a missing ledger,
// and a start later than 30 minutes after the attestation; before each send it holds the fee policy, the ledger's cap and the deployer's
// floor, nothing of the sender's in flight, and a deadline 55 minutes after the attestation.
import { committedPcr0 } from "../tee-pins"
import { main } from "./common"
import { teeRegister } from "./tee-register-run"

await main(() => teeRegister(process.argv.slice(2), committedPcr0(), process.env))
