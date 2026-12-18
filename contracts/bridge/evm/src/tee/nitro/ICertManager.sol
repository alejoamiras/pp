// SPDX-License-Identifier: MIT
// Copied from base/nitro-validator (https://github.com/base/nitro-validator) commit
// 55860bc2f7b934fa0337ca057ac18f0a53760c21, src/ICertManager.sol, unmodified. MIT; see contracts/bridge/evm/src/tee/nitro/LICENSE.
pragma solidity ^0.8.15;

interface ICertManager {
    struct VerifiedCert {
        bool ca;
        uint64 notAfter;
        int64 maxPathLen;
        bytes32 subjectHash;
        bytes pubKey;
    }

    function verifyCACert(bytes memory cert, bytes32 parentCertHash) external returns (bytes32);

    function verifyClientCert(bytes memory cert, bytes32 parentCertHash) external returns (VerifiedCert memory);
}
