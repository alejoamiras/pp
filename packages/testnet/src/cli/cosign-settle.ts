// cosign-settle <deployment file> --exit <file> --ledger <file> [--rehearse-fork <url>]
// Settles one public exit with the enclave's co-signature, with the deployer's key. Before the key read: every
// contract on its pin and the registry on the PCR0 HEAD's enclave/measurements.json records, then by eth_call the
// same co-signature over another proven checkpoint reverting UnregisteredSigner, and the real settle not reverting. After the send: the
// payee received exactly the amount, and replaying the exit reverts. <file> is the exit as cosign-settle.ts's
// exitSchema describes it.
import { committedPcr0 } from "../tee-pins"
import { cosignSettle } from "./cosign-settle-run"
import { main } from "./common"

await main(() => cosignSettle(process.argv.slice(2), committedPcr0(), process.env))
