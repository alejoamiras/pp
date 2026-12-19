// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, l1-contracts/src/core/lib/Errors.sol.
// Changed: only the registry's and registration library's errors are kept.
pragma solidity >=0.8.27;

library Errors {
  error TEERegistration__ZeroTEE();
  error TEERegistration__OffCurveTEEPubKey();
  error TEERegistration__AlreadyRegistered();
  error TEERegistration__ZeroTEEPcr0Hash();
  error TEERegistration__DebugModeTEEPcr0Hash();
  error TEERegistration__MissingTEEPcr0();
  error TEERegistration__UnapprovedTEEPcr0(bytes32 pcr0Hash);
  error TEERegistration__StaleTEEAttestation();
  error TEERegistration__InvalidTEERegistrationUserData();
  error TeeRegistry__ZeroL2Recipient();
  error TeeRegistry__ZeroCertManager();
  error TeeRegistry__ZeroNitroValidator();
  error TeeRegistry__ZeroInbox();
  error TeeRegistry__CertManagerMismatch();
}
