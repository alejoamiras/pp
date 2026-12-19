// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/oxide-lib-tee/src/attestation/attestation_data.ts.
// Changed: file name, imports and formatting only.

import { schemas, zodFor } from "@aztec-labs/foundation/schemas"

import { z } from "zod"

import { type UserData, userDataSchema } from "./user-data"

export interface AttestationData {
	/** Raw AWS Nitro attestation document: COSE_Sign1 CBOR bytes. */
	attestation: Buffer
	userData: UserData
}

export const AttestationDataSchema = zodFor<AttestationData>()(
	z.object({
		attestation: schemas.Buffer,
		userData: userDataSchema,
	}),
)
