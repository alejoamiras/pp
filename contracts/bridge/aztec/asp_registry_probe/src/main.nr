mod test;

// Test-only consumer of `asp_registry::label_check`, wired the way a token is: the registry address is
// fixed at construction. Never deployed outside tests.

use aztec::macros::aztec;

#[aztec]
pub contract AspRegistryProbe {
    use asp_registry::label_check::{assert_live, check_label, LabelPath};
    use aztec::{
        macros::{functions::{external, initializer, only_self}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::PublicImmutable,
    };

    #[storage]
    struct Storage<Context> {
        registry: PublicImmutable<AztecAddress, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(registry: AztecAddress) {
        self.storage.registry.initialize(registry);
    }

    #[external("private")]
    fn check(label: Field, path: LabelPath) -> Field {
        check_label(self.context, self.storage.registry.read(), label, path)
    }

    /// A checked exit's shape: the private check, then the public re-check of its root.
    #[external("private")]
    fn check_then_live(label: Field, path: LabelPath) {
        let anchored = check_label(self.context, self.storage.registry.read(), label, path);
        self.enqueue_self._live(anchored);
    }

    #[external("public")]
    #[only_self]
    fn _live(anchored_root: Field) {
        assert_live(self.context, self.storage.registry.read(), anchored_root);
    }

    /// `assert_live` with a caller-chosen root, for tests of the public check alone.
    #[external("public")]
    fn live(anchored_root: Field) {
        assert_live(self.context, self.storage.registry.read(), anchored_root);
    }
}
