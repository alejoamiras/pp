//! How a token checks a label against the registry from a private function.
//!
//! Time rules, in seconds, against `root_time` (the Ethereum block time the poster observed):
//! - a post lands only while `now - root_time <= MAX_OBSERVATION_LAG`;
//! - a spend needs `root_time + MAX_ROOT_AGE >= anchor + SPEND_WINDOW` and expires by
//!   `anchor + SPEND_WINDOW`.
//! So a record serves anchors up to `root_time + 1800`, and their spends land by `root_time + 3600`.

use crate::AspRootRegistry::{self, RECORD_FIELDS, RootRecord};
use aztec::{
    context::{PrivateContext, PublicContext},
    history::storage::public_storage_historical_read,
    protocol::{address::AztecAddress, traits::{Deserialize, FromField, Serialize}},
    utils::WithHash,
};
use pp_hash::{assert_lean_imt_member, hash_1};

pub use pp_hash::LabelPath;

pub global MAX_OBSERVATION_LAG: u64 = 1800;
pub global MAX_ROOT_AGE: u64 = 3600;
// One of the PXE's expiry rounding steps (3600, 1800, 1 s), so the deadline survives exactly; these
// spends share their expiry offset only with transactions whose expiry is 30 to under 60 minutes away.
pub global SPEND_WINDOW: u64 = 1800;

#[derive(Deserialize, Eq, Serialize)]
pub struct TreeRoot {
    pub root: Field,
    pub time: u64,
}

/// The one call a checked spend makes: `label` is in the tree whose root the record at the anchor
/// posted, and that record is fresh; returns that root and its time. Callers must pass their own
/// immutable registry, never an argument; the constrained common label of every note they spend; and,
/// for an unshield, emit its effects only while `context.in_revertible_phase()`, then pass the returned
/// root unchanged to an `only_self` step that calls `assert_current` before the credit.
pub fn check_label(context: &mut PrivateContext, registry: AztecAddress, label: Field, path: LabelPath) -> TreeRoot {
    // A depth-0 path proves a leaf equal to the root; refusing it keeps every proof off a collision
    // between `hash_1` and the `hash_2` that builds the root.
    assert(path.depth != 0, "path depth zero");
    let anchored = fresh_root(context, registry);
    assert_lean_imt_member(hash_1([label]), path, anchored.root);
    anchored
}

/// `check_label` for `W >= 1` labels against one record: the first label's check reads the record and sets
/// the expiry, and every other label is checked against the root it returned. The same caller duties apply.
pub fn check_labels<let W: u32>(
    context: &mut PrivateContext,
    registry: AztecAddress,
    labels: [Field; W],
    paths: [LabelPath; W],
) -> TreeRoot {
    let anchored = check_label(context, registry, labels[0], paths[0]);
    for i in 1..W {
        assert(paths[i].depth != 0, "path depth zero");
        assert_lean_imt_member(hash_1([labels[i]]), paths[i], anchored.root);
    }
    anchored
}

/// For the unshield's `only_self` public step, enqueued with the root its private check returned: it
/// must still be the registry's current root.
pub unconstrained fn assert_current(context: PublicContext, registry: AztecAddress, anchored_root: Field) {
    let current = AspRootRegistry::at(registry).get_current().view(context);
    assert(current.root == anchored_root, "root changed");
    // Implied on a real network by the private check plus the expiry; kept so this step stands alone.
    assert(current.root_time + MAX_ROOT_AGE >= context.timestamp(), "current root too old");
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
/// `anchor + SPEND_WINDOW`, or by an earlier expiry the caller already set. Returns the anchor's time.
pub fn expire_at_anchor(context: &mut PrivateContext) -> u64 {
    let anchor = context.get_anchor_block_header().timestamp();
    context.set_expiration_timestamp(anchor + SPEND_WINDOW);
    anchor
}

/// The root of the record at the anchor, which must be posted and fresh, with that record's time.
pub(crate) fn fresh_root(context: &mut PrivateContext, registry: AztecAddress) -> TreeRoot {
    assert(!registry.is_zero(), "registry unset");
    let record = record_at_anchor(context, registry);
    // Zero means nothing posted as of the anchor: before the first post, or since a poster change.
    assert(record.root != 0, "root unset");
    let anchor = expire_at_anchor(context);
    // Holds only through `post_root`'s `root_time <= now`; a record dated after its anchor would
    // stretch the freshness window.
    assert(record.root_time <= anchor, "root after anchor");
    assert(record.root_time + MAX_ROOT_AGE >= anchor + SPEND_WINDOW, "root too old");
    TreeRoot { root: record.root, time: record.root_time }
}

/// The whole record, read through its stored hash: one slot proven instead of one per field.
pub(crate) fn record_at_anchor(context: &mut PrivateContext, registry: AztecAddress) -> RootRecord {
    WithHash::<RootRecord, RECORD_FIELDS>::historical_public_storage_read(
        context.get_anchor_block_header(),
        registry,
        AspRootRegistry::storage_layout().current.slot,
    )
}
