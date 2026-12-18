// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ITeeRegistry} from "../../src/tee/ITeeRegistry.sol";

/// The one query the portal makes of its TEE registry, for suites about everything but registration;
/// `Cosign.t.sol` drives the real `TeeRegistry`.
contract StubTeeRegistry {
    mapping(address signer => bool) public isTeeRegistered;

    function register(address signer) external {
        isTeeRegistered[signer] = true;
    }
}

/// An empty stub, for suites that never settle.
function newStubTee() returns (ITeeRegistry) {
    return ITeeRegistry(address(new StubTeeRegistry()));
}
