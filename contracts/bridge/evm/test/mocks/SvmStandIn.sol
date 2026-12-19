// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";

import {SVM} from "../harness/Svm.sol";

/// Answers the harness's co-signature query with a fixed bool, for forge runs of the harness.
contract SvmStandIn {
    bool internal answer;

    function set(bool answer_) external {
        answer = answer_;
    }

    function createBool(string memory) external view returns (bool) {
        return answer;
    }
}

/// Never from a `setUp` that halmos also runs: there the cheat code must stay halmos's own.
function standInForSvm(Vm vm, bool answer) {
    vm.etch(address(SVM), address(new SvmStandIn()).code);
    SvmStandIn(address(SVM)).set(answer);
}
