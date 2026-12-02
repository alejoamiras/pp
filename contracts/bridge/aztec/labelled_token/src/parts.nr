use crate::balance_set::LabelledBalanceSet;
use asp_registry::label_check::{check_labels, LabelPath};
use aztec::{context::PrivateContext, protocol::{address::AztecAddress, traits::{Deserialize, Serialize}}};

/// One label's share of a two-label call.
#[derive(Deserialize, Eq, Serialize)]
pub struct LabelPart {
    pub amount: u128,
    pub label: Field,
    pub path: LabelPath,
}

/// Spends each part's `amount` of its label from `from` (`sub`), every label checked against one root read
/// at the anchor. Returns that root and the parts' sum. `registry` must be the token's own immutable
/// registry.
pub fn debit_parts<let W: u32>(
    context: &mut PrivateContext,
    registry: AztecAddress,
    from: LabelledBalanceSet<&mut PrivateContext>,
    parts: [LabelPart; W],
) -> (Field, u128) {
    let anchored = check_labels(context, registry, parts.map(|p: LabelPart| p.label), parts.map(|p: LabelPart| p.path));
    let mut sum = 0 as u128;
    for i in 0..W {
        let part = parts[i];
        assert(part.amount != 0, "zero amount");
        from.sub(part.label, part.amount);
        sum += part.amount;
    }
    (anchored.root, sum)
}
