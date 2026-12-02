use crate::balance_set::LabelledBalanceSet;
use asp_registry::label_check::{check_label_at, fresh_root, LabelPath};
use aztec::{context::PrivateContext, protocol::{address::AztecAddress, traits::{Deserialize, Serialize}}};

/// One label's share of a several-label payment.
#[derive(Deserialize, Eq, Serialize)]
pub struct LabelPart {
    pub amount: u128,
    pub label: Field,
    pub path: LabelPath,
}

/// Each part spends `from`'s notes of its label (at most `N`) and pays `to` under that label, with
/// `_checked_debit`'s checks; the root, its freshness and the expiry are read once for all parts.
/// `registry` must be the token's own immutable registry.
pub fn pay_parts<let W: u32, let N: u32>(
    context: &mut PrivateContext,
    registry: AztecAddress,
    from: LabelledBalanceSet<&mut PrivateContext>,
    to: LabelledBalanceSet<&mut PrivateContext>,
    parts: [LabelPart; W],
) {
    let anchored = fresh_root(context, registry);
    for i in 0..W {
        let part = parts[i];
        assert(part.amount != 0, "zero amount");
        let taken = from.try_sub_up_to::<N>(part.label, part.amount);
        assert(taken >= part.amount, "Balance too low");
        check_label_at(anchored, part.label, part.path);
        from.add(part.label, taken - part.amount);
        to.add(part.label, part.amount);
    }
}
