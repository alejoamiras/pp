// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ERC20} from "@oz/token/ERC20/ERC20.sol";

import {PlainERC20} from "./MetadataERC20s.sol";

/// A plain token with a second address: `LEGACY.transfer(to, amount)` moves the caller's balance of
/// this token, as TrueUSD's old address once forwarded to the live one. Swept as a stray, the legacy
/// address would move the reserve of a clone whose token this is.
contract DoubleEntryERC20 is PlainERC20 {
    address public immutable LEGACY;

    constructor() PlainERC20("Primary", "PRI") {
        LEGACY = address(new LegacyEntry(this));
    }

    function legacyTransfer(address from, address to, uint256 amount) external returns (bool) {
        require(msg.sender == LEGACY, "legacy only");
        _transfer(from, to, amount);
        return true;
    }
}

contract LegacyEntry {
    DoubleEntryERC20 public immutable PRIMARY;

    constructor(DoubleEntryERC20 primary) {
        PRIMARY = primary;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return PRIMARY.legacyTransfer(msg.sender, to, amount);
    }

    function balanceOf(address holder) external view returns (uint256) {
        return PRIMARY.balanceOf(holder);
    }
}

/// A stray whose every transfer out of a holder first makes one armed call and records its outcome,
/// without reverting: a test then sees both the sweep's result and how its callback fared.
contract HookedERC20 is ERC20 {
    address public target;
    bytes public data;
    bool public lastOk;
    bytes public lastReturn;
    uint256 public hooks;

    constructor() ERC20("Hooked", "HOOK") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(address target_, bytes calldata data_) external {
        target = target_;
        data = data_;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && target != address(0)) {
            hooks++;
            (lastOk, lastReturn) = target.call(data);
        }
        super._update(from, to, value);
    }
}

/// An ether recipient that refuses, or makes one armed call and records its outcome.
contract EtherRecipient {
    address public target;
    bytes public data;
    bool public refuse;
    bool public lastOk;
    bytes public lastReturn;
    uint256 public received;

    function arm(address target_, bytes calldata data_) external {
        target = target_;
        data = data_;
    }

    function setRefuse(bool on) external {
        refuse = on;
    }

    receive() external payable {
        require(!refuse, "refused");
        received += msg.value;
        if (target != address(0)) (lastOk, lastReturn) = target.call(data);
    }
}
