//! Hashes of a label born on Aztec by a shield. The bot recomputes them (TS `@pp/bridge-spec/birth`)
//! to approve a birth, so a drift leaves valid births pending.

use aztec::note::partial_note::DOM_SEP__PARTIAL_NOTE_COMMITMENT;
use aztec::protocol::address::AztecAddress;
use aztec::protocol::hash::poseidon2_hash_with_separator;
use aztec::protocol::traits::ToField;

/// The first hash round of every labelled note: it commits to the owner and the label under the note's
/// randomness, and the second round adds the slot and the value. A request's page recomputes it (TS
/// `@pp/bridge-spec/note-commitment`) to list only the requests that pay the account reading them.
pub fn note_commitment(owner: AztecAddress, label: Field, randomness: Field) -> Field {
    poseidon2_hash_with_separator([owner.to_field(), label, randomness], DOM_SEP__PARTIAL_NOTE_COMMITMENT)
}

/// Frozen separators: the ASCII words "pbl1", "pbn1", "pbi1".
pub global DOM_SEP__PP_BIRTH_LABEL: u32 = 0x70626c31;
pub global DOM_SEP__PP_BIRTH_NULLIFIER: u32 = 0x70626e31;
pub global DOM_SEP__PP_BIRTH_ID: u32 = 0x70626931;

/// `label′`, the label of the shielded note.
pub fn birth_label(token: AztecAddress, owner: AztecAddress, amount: u128, birth_secret: Field) -> Field {
    poseidon2_hash_with_separator(
        [token.to_field(), owner.to_field(), amount as Field, birth_secret],
        DOM_SEP__PP_BIRTH_LABEL,
    )
}

/// The inner birth nullifier; the protocol silos it by the pushing contract (the token).
pub fn birth_nullifier(owner: AztecAddress, birth_secret: Field) -> Field {
    poseidon2_hash_with_separator([owner.to_field(), birth_secret], DOM_SEP__PP_BIRTH_NULLIFIER)
}

/// The id the shield's public debit emits.
pub fn birth_id(label: Field, birth_secret: Field) -> Field {
    poseidon2_hash_with_separator([label, birth_secret], DOM_SEP__PP_BIRTH_ID)
}

/// Frozen separators: the ASCII words "prl1", "prn1", "prk1". A request's birth has its own domains, so
/// opening one never consumes a secret a shield draws, and its label is never a shield's.
pub global DOM_SEP__PP_REQUEST_LABEL: u32 = 0x70726c31;
pub global DOM_SEP__PP_REQUEST_NULLIFIER: u32 = 0x70726e31;
pub global DOM_SEP__PP_REQUEST_KEY: u32 = 0x70726b31;

/// The label of a request's note. Its amount and payer are set later in public, so the label commits to
/// neither; the single payment that names the request's commitment fixes both. The birth secret never
/// leaves the recipient and the intake, so a payer holding the request's code cannot compute it.
pub fn request_label(token: AztecAddress, birth_secret: Field) -> Field {
    poseidon2_hash_with_separator([token.to_field(), birth_secret], DOM_SEP__PP_REQUEST_LABEL)
}

/// The inner nullifier of a request's birth; the protocol silos it by the token.
pub fn request_nullifier(birth_secret: Field) -> Field {
    poseidon2_hash_with_separator([birth_secret], DOM_SEP__PP_REQUEST_NULLIFIER)
}

/// The hash of a request's payment key: the intake sees it, while the key itself travels only in the code.
pub fn request_key_hash(key: Field) -> Field {
    poseidon2_hash_with_separator([key], DOM_SEP__PP_REQUEST_KEY)
}

/// Frozen separators: the ASCII words "prv1", "prc1".
pub global DOM_SEP__PP_REQUEST_VALIDITY: u32 = 0x70727631;
pub global DOM_SEP__PP_REQUEST_COMPLETION: u32 = 0x70726331;

/// The inner nullifier an opening pushes, binding the note's commitment to the payment key's hash and to
/// the intake that received the announcement; the protocol silos it by the token.
pub fn request_validity(commitment: Field, key_hash: Field, intake: AztecAddress) -> Field {
    poseidon2_hash_with_separator([commitment, key_hash, intake.to_field()], DOM_SEP__PP_REQUEST_VALIDITY)
}

/// The inner nullifier a payment pushes, so a commitment is completed once; the protocol silos it by the token.
pub fn request_completion(commitment: Field) -> Field {
    poseidon2_hash_with_separator([commitment], DOM_SEP__PP_REQUEST_COMPLETION)
}

/// Frozen separators: the ASCII words "prs1", "prv2", "pre1". A sealed request announces nothing: its birth
/// secret comes from an ECDH between a fresh key `E` and the intake's address, and only `E.x` goes public.
pub global DOM_SEP__PP_REQUEST_SECRET: u32 = 0x70727331;
pub global DOM_SEP__PP_REQUEST_SEALED_VALIDITY: u32 = 0x70727632;
pub global DOM_SEP__PP_REQUEST_EPHEMERAL: u32 = 0x70726531;

/// A sealed request's birth secret, from `shared`: aztec-nr's app-siloed ECDH secret between the opening's
/// ephemeral key and the intake's address, siloed to the token. The opener computes it from the ephemeral
/// secret key, the intake from its address secret and `E.x`; nobody else can.
pub fn request_secret(shared: Field) -> Field {
    poseidon2_hash_with_separator([shared], DOM_SEP__PP_REQUEST_SECRET)
}

/// `request_validity` for a sealed request: it also binds `eph_x`, so a payment names the one `E` its label
/// derives from.
pub fn request_sealed_validity(commitment: Field, key_hash: Field, intake: AztecAddress, eph_x: Field) -> Field {
    poseidon2_hash_with_separator(
        [commitment, key_hash, intake.to_field(), eph_x],
        DOM_SEP__PP_REQUEST_SEALED_VALIDITY,
    )
}

/// The inner nullifier a sealed request's payment pushes over `E.x`, so a label is paid once even when an
/// opener reuses `E` across commitments. `RequestPaid` reveals `E.x`, so no opening may push it.
pub fn request_ephemeral_nullifier(eph_x: Field) -> Field {
    poseidon2_hash_with_separator([eph_x], DOM_SEP__PP_REQUEST_EPHEMERAL)
}
