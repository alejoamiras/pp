// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// halmos's cheat code, which answers at this address under halmos only; a forge suite that runs
/// the harness must etch a stand-in here first.
interface Svm {
    function createBool(string memory name) external pure returns (bool);
}

Svm constant SVM = Svm(0xF3993A62377BCd56AE39D773740A5390411E8BC9);
