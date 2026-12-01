use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

/// `value` under a deposit `label`. Only the bridge's mint (a pool label) and a shield (a new birth
/// label) choose a label; every other output copies it from the notes it spends.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct LabelledNote {
    pub label: Field,
    pub value: u128,
}
