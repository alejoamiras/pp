pub mod label_check;
mod test;
pub mod update_lock;

// The latest ASP roots on Aztec, attested by one poster: `pool_root` is Ethereum's ASP root at
// `l1_block` (checkable there), `birth_root` approves labels born on Aztec (checkable nowhere), and
// `root` joins them. A checked spend proves its label against `root` or `prior_root`, the root of the
// record this one replaced, which a post keeps only while its lists still hold every label of that
// record. No record ages out. The admin can only replace the poster, which clears the record, and set
// the birth intake.

use aztec::macros::aztec;

#[aztec]
pub contract AspRootRegistry {
    use crate::{label_check::MAX_OBSERVATION_LAG, update_lock::lock_class_updates};
    use pp_hash::{hash_2, MAX_SUBTREE_DEPTH};
    use aztec::{
        context::PublicContext,
        macros::{events::event, functions::{external, initializer, view}, storage::storage},
        protocol::{address::{AztecAddress, EthAddress}, traits::{Deserialize, Packable, Serialize}},
        state_vars::{PublicImmutable, PublicMutable},
        utils::WithHash,
    };

    /// `RootRecord`'s packed length: one storage slot per field, then `WithHash`'s hash in the next.
    pub global RECORD_FIELDS: u32 = 7;

    #[derive(Deserialize, Eq, Packable, Serialize)]
    pub struct RootRecord {
        pub sequence: u64,
        pub pool_root: Field,
        pub birth_root: Field,
        pub l1_block: u64,
        pub root_time: u64,
        /// `hash_2([pool_root, birth_root])`, or 0 in a cleared record.
        pub root: Field,
        /// The root of the record this one replaced, while a checked spend may still prove against it;
        /// 0 once retired, and in a cleared record. Last, so every other field keeps its storage offset.
        pub prior_root: Field,
    }

    impl RootRecord {
        fn posted(
            sequence: u64,
            pool_root: Field,
            birth_root: Field,
            l1_block: u64,
            root_time: u64,
            prior_root: Field,
        ) -> Self {
            let root = hash_2([pool_root, birth_root]);
            RootRecord { sequence, pool_root, birth_root, l1_block, root_time, root, prior_root }
        }

        fn cleared(sequence: u64) -> Self {
            RootRecord { sequence, pool_root: 0, birth_root: 0, l1_block: 0, root_time: 0, root: 0, prior_root: 0 }
        }
    }

    // Events keep the order of several updates in one block, which a storage read at its end loses.
    // Storage stays the authority.

    /// Every accepted post, with `RootRecord`'s fields in its order, then `ListSizes`'.
    #[event]
    pub struct RootPosted {
        pub sequence: u64,
        pub pool_root: Field,
        pub birth_root: Field,
        pub l1_block: u64,
        pub root_time: u64,
        pub root: Field,
        pub prior_root: Field,
        pub pool_size: u32,
        pub birth_size: u32,
    }

    /// How many leaves built each root of the current record; zero for a root that is zero. A LeanIMT
    /// root does not fix its leaf count, so a list collapsed into inner nodes builds to the same root:
    /// a client refuses a list whose length differs.
    #[derive(Deserialize, Eq, Packable, Serialize)]
    pub struct ListSizes {
        pub pool: u32,
        pub birth: u32,
    }

    // Raw storage outside `Storage`: the token, hub and probe artifacts embed the registry's storage
    // layout, which their class ids hash. `pool` is here and `birth` one slot up, far above the declared
    // slots; the registry has no maps. "list_sizes" in ASCII.
    pub global SIZES_SLOT: Field = 0x6c6973745f73697a6573;

    // The most leaves one subtree, and so one list, can hold.
    global MAX_LIST_SIZE: u32 = 1 << MAX_SUBTREE_DEPTH;

    /// `sequence` is the cleared record's own, one past the record the reset replaced; the next post
    /// takes the one after it.
    #[event]
    pub struct PosterChanged {
        pub sequence: u64,
        pub poster: AztecAddress,
    }

    #[event]
    pub struct BirthIntakeChanged {
        pub intake: AztecAddress,
    }

    #[storage]
    struct Storage<Context> {
        admin: PublicImmutable<AztecAddress, Context>,
        poster: PublicMutable<AztecAddress, Context>,
        // Stored with its hash so a private read proves one slot instead of one per field.
        current: PublicMutable<WithHash<RootRecord, RECORD_FIELDS>, Context>,
        birth_intake: PublicMutable<AztecAddress, Context>,
    }

    /// `asp_signer` is the L1 key that signs this registry's root records and `asp_window` the seconds a
    /// signature stays live. Neither is stored: the registry's address binds them through its initialization
    /// hash, and a verifier reads them from the address's preimage.
    #[external("public")]
    #[initializer]
    fn constructor(
        admin: AztecAddress,
        poster: AztecAddress,
        birth_intake: AztecAddress,
        asp_signer: EthAddress,
        asp_window: u32,
    ) {
        assert(!admin.is_zero(), "zero admin");
        asp_signer.validate();
        assert(!asp_signer.is_zero(), "zero asp signer");
        assert(asp_window != 0, "zero asp window");
        self.storage.admin.initialize(admin);
        self.storage.poster.write(poster);
        self.storage.birth_intake.write(birth_intake);
        lock_class_updates(self.context);
    }

    /// `root_time` is the timestamp of Ethereum block `l1_block`, the block the poster read;
    /// `pool_size` and `birth_size` are the lengths of the lists the two roots were built from.
    /// `keep_prior` is the root of the record the poster judged these lists against, when they hold every
    /// label of that record; 0 retires it. The current record's root stays spendable as the prior only if
    /// `keep_prior` names it and neither list got shorter; anything else retires it, so a removal, or a
    /// record swapped in after the poster read, never leaves a dropped label spendable.
    #[external("public")]
    fn post_root(
        sequence: u64,
        pool_root: Field,
        birth_root: Field,
        l1_block: u64,
        root_time: u64,
        pool_size: u32,
        birth_size: u32,
        keep_prior: Field,
    ) {
        assert(self.msg_sender() == self.storage.poster.read(), "not poster");
        let current = self.storage.current.read().get_value();
        // A retried or stale post fails instead of overwriting a newer one.
        assert(sequence == current.sequence + 1, "sequence not next");
        assert(pool_root != 0, "zero pool root");
        assert(l1_block >= current.l1_block, "l1 block regressed");
        assert(root_time >= current.root_time, "root time regressed");
        // Guards a bot that reposts a stalled block with its own clock: one Ethereum block has one time.
        assert((l1_block > current.l1_block) | (root_time == current.root_time), "new time on same block");
        let now = self.context.timestamp();
        assert(root_time <= now, "root time in the future");
        assert(now - root_time <= MAX_OBSERVATION_LAG, "observation too old");
        assert(pool_size != 0, "zero pool size");
        assert((birth_size == 0) == (birth_root == 0), "birth size and root disagree");
        assert((pool_size <= MAX_LIST_SIZE) & (birth_size <= MAX_LIST_SIZE), "size too large");
        let held = read_sizes(self.context);
        // Honest leaves cannot build the same root at another length: that is a list collapsed into inner
        // nodes, which would shrink a list while every old path still proves.
        assert((pool_root != current.pool_root) | (pool_size == held.pool), "size changed under same root");
        assert((birth_root != current.birth_root) | (birth_size == held.birth), "size changed under same root");
        // A shorter list dropped a leaf, so it retires whatever the poster said.
        let kept = (keep_prior != 0)
            & (keep_prior == current.root)
            & (pool_size >= held.pool)
            & (birth_size >= held.birth);
        let root = hash_2([pool_root, birth_root]);
        // A re-post of the same lists is no new record for the prior: it keeps the one already live.
        let prior_root = if !kept {
            0
        } else if root == current.root {
            current.prior_root
        } else {
            current.root
        };
        let record = RootRecord::posted(sequence, pool_root, birth_root, l1_block, root_time, prior_root);
        // A cleared record's 0 means "nothing posted"; no post may look like one.
        assert(record.root != 0, "zero root");
        self.storage.current.write(WithHash::new(record));
        write_sizes(self.context, ListSizes { pool: pool_size, birth: birth_size });
        self.emit(
            RootPosted {
                sequence,
                pool_root,
                birth_root,
                l1_block,
                root_time,
                root: record.root,
                prior_root,
                pool_size,
                birth_size,
            },
        );
    }

    /// A dead address freezes posting. The cleared record voids both roots. Clearing the block and the time lets the next poster recover from
    /// an `l1_block` at the top of its range, whether a stolen key or the poster's Ethereum endpoint
    /// supplied it. The cleared record takes the next sequence, so a post
    /// prepared against the record it replaces can no longer land. Each post or reset adds one, so the
    /// sequence cannot run out.
    #[external("public")]
    fn set_poster(next: AztecAddress) {
        assert_admin(self.msg_sender(), self.storage.admin.read());
        let sequence = self.storage.current.read().get_value().sequence + 1;
        self.storage.current.write(WithHash::new(RootRecord::cleared(sequence)));
        write_sizes(self.context, ListSizes { pool: 0, birth: 0 });
        self.storage.poster.write(next);
        self.emit(PosterChanged { sequence, poster: next });
    }

    /// Zero pauses shields anchored after it: the token's read of the intake rejects it.
    #[external("public")]
    fn set_birth_intake(next: AztecAddress) {
        assert_admin(self.msg_sender(), self.storage.admin.read());
        self.storage.birth_intake.write(next);
        self.emit(BirthIntakeChanged { intake: next });
    }

    #[contract_library_method]
    fn assert_admin(sender: AztecAddress, admin: AztecAddress) {
        assert(sender == admin, "not admin");
    }

    // The only write of the sizes `get_sizes` reads.
    #[contract_library_method]
    fn write_sizes(context: PublicContext, sizes: ListSizes) {
        context.storage_write(SIZES_SLOT, sizes);
    }

    #[contract_library_method]
    fn read_sizes(context: PublicContext) -> ListSizes {
        context.storage_read(SIZES_SLOT)
    }

    #[external("public")]
    #[view]
    fn get_current() -> RootRecord {
        self.storage.current.read().get_value()
    }

    #[external("public")]
    #[view]
    fn get_sizes() -> ListSizes {
        read_sizes(self.context)
    }

    #[external("public")]
    #[view]
    fn get_admin() -> AztecAddress {
        self.storage.admin.read()
    }

    #[external("public")]
    #[view]
    fn get_poster() -> AztecAddress {
        self.storage.poster.read()
    }

    #[external("public")]
    #[view]
    fn get_birth_intake() -> AztecAddress {
        self.storage.birth_intake.read()
    }
}
