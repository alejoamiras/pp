use asp_registry::label_check::LabelPath;
use aztec::protocol::traits::{Deserialize, Serialize};

/// One label's share of a two-label call.
#[derive(Deserialize, Eq, Serialize)]
pub struct LabelPart {
    pub amount: u128,
    pub label: Field,
    pub path: LabelPath,
}
