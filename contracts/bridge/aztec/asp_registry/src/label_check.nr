//! How a token checks a label against the registry from a private function.
//!
//! Time rules, in seconds:
//! - a post lands only while `now - root_time <= MAX_OBSERVATION_LAG`;
//! - a checked spend expires by `anchor + SPEND_WINDOW`, a shield or request opening by
//!   `anchor + INTAKE_WINDOW`;
//! - a record has no age limit: if posts stop, its two roots stay spendable.

use crate::AspRootRegistry::{self, RECORD_FIELDS, RootRecord};
use aztec::{
    context::{PrivateContext, PublicContext},
    history::storage::public_storage_historical_read,
    protocol::{address::AztecAddress, traits::FromField},
    utils::WithHash,
};
use pp_hash::{assert_lean_imt_member_of, hash_1};

pub use pp_hash::LabelPath;

pub global MAX_OBSERVATION_LAG: u64 = 1800;
// Below the PXE's 1800 s expiry step, so the published expiry is exactly `anchor + 600`: an offset that
// marks a checked spend of this token to anyone who reads the transaction, unless another bound in the
// same transaction is earlier.
pub global SPEND_WINDOW: u64 = 600;
// One of the PXE's expiry steps (3600, 1800, 1 s), so the deadline survives exactly; shields and request
// openings share their offset with every transaction whose expiry is 30 to under 60 minutes away.
pub global INTAKE_WINDOW: u64 = 1800;

/// The roots a checked spend may prove against at its anchor: the record's `root`, and `prior_root` unless
/// it is 0.
pub struct LiveRoots {
    pub root: Field,
    pub prior_root: Field,
}

/// The one call a checked spend makes: `label` is in the tree of either live root of the record at the
/// anchor; returns the root it matched. Callers must pass their own immutable registry, never an argument;
/// the constrained common label of every note they spend; and, for an unshield, emit its effects only
/// while `context.in_revertible_phase()`, then pass the returned root unchanged to an `only_self` step
/// that calls `assert_live` before the credit.
pub fn check_label(context: &mut PrivateContext, registry: AztecAddress, label: Field, path: LabelPath) -> Field {
    // A depth-0 path proves a leaf equal to the root; refusing it keeps every proof off a collision
    // between `hash_1` and the `hash_2` that builds the root.
    assert(path.depth != 0, "path depth zero");
    let live = live_roots(context, registry);
    assert_lean_imt_member_of(hash_1([label]), path, live.root, live.prior_root)
}

/// `check_label` for `W >= 1` labels: the first label's check reads the record and sets the expiry, and
/// every other label must prove against the root the first one matched, the one root an unshield's public
/// step re-checks. The same caller duties apply.
pub fn check_labels<let W: u32>(
    context: &mut PrivateContext,
    registry: AztecAddress,
    labels: [Field; W],
    paths: [LabelPath; W],
) -> Field {
    let root = check_label(context, registry, labels[0], paths[0]);
    for i in 1..W {
        assert(paths[i].depth != 0, "path depth zero");
        let _ = assert_lean_imt_member_of(hash_1([labels[i]]), paths[i], root, 0);
    }
    root
}

/// For the unshield's `only_self` public step, enqueued with the root its private check returned: it must
/// still be one of the registry's two live roots. A post that drops a label retires the prior, so this
/// refuses a spend proven against the record before a removal.
pub unconstrained fn assert_live(context: PublicContext, registry: AztecAddress, anchored_root: Field) {
    // A retired or cleared record's prior is 0; a 0 here must not match it.
    assert(anchored_root != 0, "root retired");
    let current = AspRootRegistry::at(registry).get_current().view(context);
    assert((anchored_root == current.root) | (anchored_root == current.prior_root), "root retired");
}

/// The intake that receives birth announcements, as of the anchor. Zero means shields are paused.
pub fn birth_intake_at_anchor(context: &mut PrivateContext, registry: AztecAddress) -> AztecAddress {
    assert(!registry.is_zero(), "registry unset");
    let intake = AztecAddress::from_field(public_storage_historical_read(
        context.get_anchor_block_header(),
        AspRootRegistry::storage_layout().birth_intake.slot,
        registry,
    ));
    assert(!intake.is_zero(), "birth intake unset");
    intake
}

/// The one expiry rule for a transaction that read the registry at its anchor: it lands by
/// `anchor + window`, or by an earlier expiry the caller already set. Returns the anchor's time.
pub fn expire_at_anchor(context: &mut PrivateContext, window: u64) -> u64 {
    let anchor = context.get_anchor_block_header().timestamp();
    context.set_expiration_timestamp(anchor + window);
    anchor
}

/// The live roots of the record at the anchor, which must be posted; sets the spend's expiry.
pub(crate) fn live_roots(context: &mut PrivateContext, registry: AztecAddress) -> LiveRoots {
    assert(!registry.is_zero(), "registry unset");
    let record = record_at_anchor(context, registry);
    // Zero means nothing posted as of the anchor: before the first post, or since a poster change.
    assert(record.root != 0, "root unset");
    let _ = expire_at_anchor(context, SPEND_WINDOW);
    LiveRoots { root: record.root, prior_root: record.prior_root }
}

/// The whole record, read through its stored hash: one slot proven instead of one per field.
pub(crate) fn record_at_anchor(context: &mut PrivateContext, registry: AztecAddress) -> RootRecord {
    WithHash::<RootRecord, RECORD_FIELDS>::historical_public_storage_read(
        context.get_anchor_block_header(),
        registry,
        AspRootRegistry::storage_layout().current.slot,
    )
}
