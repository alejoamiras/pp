// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ERC20} from "@oz/token/ERC20/ERC20.sol";

/// Takes one extra unit from the sender of every transfer: an issuer that turned on a fee charged to
/// the payer, which a portal paying exits must refuse rather than drain its reserve.
contract SurchargeERC20 is ERC20 {
    constructor() ERC20("Surcharge", "SUR") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from != address(0) && to != address(0)) super._update(from, address(0xFEE), 1);
    }
}

/// Refuses every transfer out of a frozen holder, as an issuer's blocklist does: a portal's payout
/// then reverts, and the settle must take its consumption and count with it.
contract FreezableERC20 is ERC20 {
    error Frozen(address holder);

    mapping(address holder => bool) public frozen;

    constructor() ERC20("Freezable", "FRZ") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function freeze(address holder, bool on) external {
        frozen[holder] = on;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (frozen[from]) revert Frozen(from);
        super._update(from, to, value);
    }
}

/// A payout priced like FiatToken's, for use behind an `ERC1967Proxy`: the delegatecall reads the
/// implementation slot, then a transfer reads a pause flag and both parties' blocklist entries before
/// the balances. Its metadata is constant because the proxy never runs a constructor.
contract BlocklistERC20 is ERC20 {
    error Refused();

    bool public paused;
    mapping(address holder => bool) public blocked;

    constructor() ERC20("", "") {}

    function name() public pure override returns (string memory) {
        return "Blocklist";
    }

    function symbol() public pure override returns (string memory) {
        return "BLK";
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (paused || blocked[from] || blocked[to]) revert Refused();
        super._update(from, to, value);
    }
}
