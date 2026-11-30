# TokenBridgeHub — what each TXE test proves, and where the other side of the bridge pins it

The hub's TXE suite (`src/test/*.nr`, every name in `txe-manifest.txt`) runs the real contract
against injected L1→L2 messages. Every property that crosses the L1↔L2 boundary has a counterpart on
the L1 side (`contracts/bridge/evm/test`), in `packages/bridge-spec` or in `packages/bridge-core`;
this map is how a reviewer checks that a property is pinned on BOTH ends, not asserted on one and
assumed on the other.

The TXE cannot run the protocol class-registry path (`publish_contract_instance_for_public_execution`),
so no TXE test consumes a register leaf. The `register` helper pre-registers each LabelledToken
instance through the raw deploy oracle, checks it against `derive_token`, and makes the two public
calls `register_token` enqueues (the token's constructor and `_register`) as the hub. The refusals
before the publish run `register_token` itself with factory-secret leaves, and
`register_token_reaches_the_publish` pins that it consumes and gets as far as the publish's
class-nullifier read. The hub's local-network suite
(`packages/bridge-core/test/integration/hub/hub.network.test.ts`) is the gate for the consume and the
publish (N1) and for leaf replay (N8). A TXE block carries no L2→L1 message, so that suite is also
where the exit message is checked against the real Outbox.

| Property | TXE (`src/test/`) | L1 / TS counterpart |
|---|---|---|
| The register message is `sha256ToField(register(token, portal, nameWord, symbolWord, decimals))` with secret `compute_secret_hash([0])` | `register.nr::register_token_reaches_the_publish`; N1 | `Keystone.t.sol`, `register-hash.test.ts`, keystone crate `register_matches_l1_and_ts` / `register_secret_hash_is_pinned` |
| Only the factory's messages register (sender-keyed) | `register_from_foreign_sender_rejected` | `BlackhatFactory` F-1 (front-run yields the identical factory-sent message); `PortalFactoryInvariant` I4 (one register per portal) |
| The portal inside the content is the one bound | `register_with_swapped_portal_rejected`, `two_tokens_register_independently` | `PortalFactory.t.sol` tuple test (`portal == predictPortal`, event/registration/message agree); `FormalFactory` `check_predictPortal_isCreate2OfInitcode` |
| Wrong or swapped metadata fails in the private phase with no side effects (a correct retry afterwards is observable only on a network — a failed TXE call aborts the test) | `wrong_metadata_fails_before_any_side_effect`, `register_with_wrong_name_word_rejected`, `register_with_swapped_words_rejected` | `BlackhatFactory` F-4 (metadata frozen at creation) |
| One registration per ERC-20, first wins (both the `token_of` and the `portal_of` branch, as fixtures: the factory never sends a second leaf); leaves cannot be replayed | `second_registration_for_same_erc20_rejected`, `second_registration_of_same_token_other_portal_rejected`; N8 (replay fails at the consume, mappings unchanged) | `createPortal` idempotence (`PortalFactory.t.sol`, `PortalFactoryInvariant` I1) |
| Anyone may register; the depositor's claim is unaffected | N1 (the deployer registers, another account claims) | `BlackhatFactory` F-1 |
| `register_token` publishes the derived token, and the claimed note reaches the claimer's own wallet | `register_token_reaches_the_publish` (up to the publish) | N1 |
| Discovery never reverts | `discovery_reads_zero_for_unregistered` | `factory-abi.ts` `portalOf`/`tokenOf` (zero when unregistered) |
| Every u8 decimals registers | `decimals_extremes_register` | `PortalFactory.t.sol` decimals 0/18/19/38/255 |
| The in-circuit LabelledToken address equals bridge-core's derivation, registry included | `keystone_hub_token_address_matches_bridge_core`, `keystone_hub_token_address_binds_the_registry`, `keystone_oversized_word_is_rejected` | `hub-token.test.ts`; `noir-artifact-classids.test.ts` (LabelledToken + hub class ids) |
| The claim consumes `bridge_content_v1(nullifier, hash_2([change_precommitment, label]), amount)` and mints that amount under that label | `claim.nr::claim_from_pool_mints_under_the_label`, `…_wrong_label`, `…_wrong_precommitment`, `…_wrong_amount`, `…_wrong_nullifier` | `BridgeMessageV1.sol` + `BridgeMessageV1.t.sol`; `@pp/bridge-spec` `bridgeContentV1` and `vectors/v1.json`; keystone crate `vectors_v1.nr` (`vectors:nargo`) |
| The secret is derived from the claim salt and the claiming account, so no other account can claim | `…_other_account`, `…_wrong_salt` | `claim-secret.ts` + keystone crate `derive_claim_secret` vectors; `check-sole-consumer.sh` (the claim's dataflow) |
| The portal comes from the claimed token, so a deposit through portal A cannot mint token B | `…_wrong_token` | — (L2-only: the expected sender is `portal_of[token]`) |
| Each message is consumable once, at its own leaf | `…_wrong_leaf_index`, `…_replay` | — (L2 message tree) |
| An unregistered token dies on the uninitialized portal slot | `…_unregistered_token` | — (L2-only) |
| Zero amount and zero label are refused by name before any consume | `…_zero_amount` (`AmountOutOfRange`, the encoder's), `…_zero_label` (`claim label is zero`, the hub's) | `BridgeMessageV1.t.sol` (`AmountOutOfRange`); `@pp/bridge-spec` `vectors/rejections.ts` |
| A ragequit burns exactly `amount` of the caller's `label` notes and leaves its other labels | `ragequit.nr::ragequit_burns_exactly_with_no_registry`, `ragequit_keeps_other_labels` | the token's own `burn_for_exit` cases (`labelled_token/src/test/burn.nr`) |
| The ticket is the transaction's only public log and carries the burn's token, payee, amount and label; nothing in it names the holder | `ragequit_ticket_matches_the_burn` | N2 reads it back through `getPublicEvents` and checks that no public log carries the holder |
| The exit message is `ragequit_content_v1(payee, amount, label)` to the token's portal, and the portal settles it once, paying exactly | — (a TXE block carries no L2→L1 message) | `BridgeMessageV1.sol` + `BridgeMessageV1.t.sol`; `PortalVectors.t.sol::test_ragequit_isTheOutboxContentOfARagequit`; `ProcessorPortal.t.sol::test_settleRagequit_paysExactlyAndConsumesItsMessage`; `@pp/bridge-spec` `ragequitContentV1`; N2 matches the transaction's only message hash and consumes it on the real Outbox |
| Every refusal comes before the burn, by name: a burn-first hub fails each with another message (the token's `Balance too low` or `zero amount`, or a missing token instance) | `…_zero_amount` (`AmountOutOfRange`), `…_zero_payee` (`ZeroPayee`), `…_wide_payee` (`PayeeOutOfRange`), `…_zero_label` (`LabelOutOfRange`), `…_portal_payee` (`exit payee is the portal`, the hub's), `…_unregistered_token`; controls `…_over_balance`, `…_other_label` | `BridgeMessageV1.t.sol` and `@pp/bridge-spec` `vectors/rejections.ts` (the shared names); the portal refuses the same payee and label at settle time (`ProcessorPortal.t.sol::test_settle_refusesBadPayeeOrLabel`, `FormalProcessorPortal.t.sol::check_settle_badPayeeOrLabel_reverts`); N3 sends each refusal through a wallet and reads the balance after it |
| A public exit burns exactly `amount` of the caller's public balance | `exit.nr::exit_public_burns_exactly` | the token's own `burn_public_for_exit` cases (`labelled_token/src/test/public.nr`); N4 reads the balance after it |
| The transaction's two public logs are the token's burn (holder, zero, amount), then the ticket (token, payee, amount) | `exit_public_ticket_matches_the_burn` | N4 reads the ticket back through `getPublicEvents` |
| The public exit's message is `exit_content_v1(payee, amount)` to the token's portal, and the portal settles it once, paying exactly with label 0 | — (a TXE block carries no L2→L1 message) | `PortalVectors.t.sol::test_out_isTheOutboxContentOfAPublicExit`; `ProcessorPortal.t.sol::test_settlePublicExit_paysExactlyWithLabelZero`; `SettleRealOutbox.t.sol::test_ragequitAndPublicExitDoNotCross` and `::test_eachTicketPaysOnce`; `@pp/bridge-spec` `exitContentV1`; N4 matches the transaction's only message hash and consumes it on the real Outbox |
| Every public-exit refusal comes before the burn, by name: a burn-first hub fails each with the token's `Balance too low` or `zero amount`, or a missing token instance | `exit.nr::exit_public_failure_zero_amount` (`AmountOutOfRange`), `…_zero_payee` (`ZeroPayee`), `…_wide_payee` (`PayeeOutOfRange`), `…_portal_payee` (`exit payee is the portal`), `…_unregistered_token`; control `…_over_balance` | `BridgeMessageV1.t.sol` and `@pp/bridge-spec` `vectors/rejections.ts` (the shared names); N5 sends each refusal through a wallet and reads the public balance after it |
| A private exit burns exactly `amount` of the caller's `label` notes, keeping the change under the label | `exit_private.nr::exit_private_burns_exactly_and_keeps_change_label` | the token's `burn_checked_for_exit` cases (`labelled_token/src/test/burn.nr`, `shield.nr`); X2 |
| The private exit's only public log is the ticket (token, payee, amount); nothing names the holder | `exit_private_ticket_names_no_holder` | N6 checks its public call requests; X2 checks the submitted transaction and its landed effect |
| The private exit's message is `exit_content_v1(payee, amount)`, settled by `settlePublicExit` | — (a TXE block carries no L2→L1 message) | the public exit's L1 and spec rows above; X2 settles it on the real portal |
| The private exit's refusals come before the burn, by name; its screen refuses a revoked label and a stale record; it burns only the caller's notes | `exit_private_failure_zero_amount`, `…_zero_payee`, `…_wide_payee`, `…_portal_payee`, `…_unregistered_token`, `…_revoked_label` (`NotMember`), `…_stale_root` (`root too old`), `…_other_accounts_label`; control `…_over_balance` | `check.nr` (the token's check matrix); N6 (a root change between proving and inclusion reverts it) |
| `_register`, `_ragequit_ticket` and `_exit_ticket` are only-self | `guards.nr` | — |
