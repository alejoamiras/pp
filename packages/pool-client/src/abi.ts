// Ours, not the SDK's: its 1.0.2 bundle lacks several declared ABI constants. Pinned to the compiled
// contracts by test/proof/abi.test.ts.

const error = <const N extends string>(name: N) => ({ type: "error", name, inputs: [] }) as const

export const POOL_VAULT_ERRORS_ABI = [
	error("PoolVault_CommitmentAlreadyUsed"),
	error("PoolVault_CommitmentNotFound"),
	error("PoolVault_InvalidASPRoot"),
	error("PoolVault_InvalidDepositProof"),
	error("PoolVault_InvalidMaxTreeSize"),
	error("PoolVault_InvalidOwnerAddress"),
	error("PoolVault_InvalidProcessor"),
	error("PoolVault_InvalidRagequitProof"),
	error("PoolVault_InvalidTransactProof"),
	error("PoolVault_InvalidValue"),
	error("PoolVault_NullifierAlreadySpent"),
	error("PoolVault_ProofContextMismatch"),
	error("PoolVault_StateTreeFull"),
	error("PoolVault_TokenIdMustBeZeroOnInternalTransfer"),
	error("PoolVault_UnexpectedETHAmount"),
	error("PoolVault_UnknownKeystoreRoot"),
	error("PoolVault_UnknownStateRoot"),
	error("PoolVault_ZeroValueRagequit"),
] as const

export const POOL_VAULT_EVENTS_ABI = [
	{
		type: "event",
		name: "Transacted",
		inputs: [
			{ name: "outputCommitments", type: "uint256[]", indexed: false },
			{ name: "nullifierHashes", type: "uint256[]", indexed: false },
			{ name: "asset", type: "address", indexed: true },
			{ name: "withdrawnValue", type: "uint256", indexed: false },
			{ name: "caller", type: "address", indexed: true },
		],
	},
	{
		type: "event",
		name: "Note",
		inputs: [
			{ name: "hint", type: "bytes32", indexed: true },
			{ name: "data", type: "bytes", indexed: false },
		],
	},
] as const

export const POOL_VAULT_VIEWS_ABI = [
	{
		type: "function",
		name: "isKnownRoot",
		inputs: [{ name: "_root", type: "uint256" }],
		outputs: [{ name: "_isKnown", type: "bool" }],
		stateMutability: "view",
	},
	{ type: "function", name: "keystore", inputs: [], outputs: [{ name: "_keystore", type: "address" }], stateMutability: "view" },
	{
		type: "function",
		name: "commitments",
		inputs: [{ name: "_commitmentHash", type: "uint256" }],
		outputs: [{ name: "_createdAt", type: "uint256" }],
		stateMutability: "view",
	},
] as const

export const KEYSTORE_VIEWS_ABI = [
	{ type: "function", name: "currentRoot", inputs: [], outputs: [{ name: "_root", type: "uint256" }], stateMutability: "view" },
	{
		type: "function",
		name: "previousRoots",
		inputs: [{ name: "_root", type: "uint256" }],
		outputs: [{ name: "_validUntil", type: "uint256" }],
		stateMutability: "view",
	},
] as const

/** The owner's two keys as the keystore holds them, and the two calls that set them for `msg.sender`. */
export const KEYSTORE_REGISTRATION_ABI = [
	{
		type: "function",
		name: "nullifyingKeys",
		inputs: [{ name: "_account", type: "address" }],
		outputs: [{ name: "_nullifyingKeyHash", type: "uint256" }],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "viewingKeys",
		inputs: [{ name: "_account", type: "address" }],
		outputs: [{ name: "_viewingKey", type: "bytes32" }],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "setAuthPolicy",
		inputs: [
			{ name: "_authDigest", type: "uint256" },
			{ name: "_nullifyingKeyHash", type: "uint256" },
		],
		outputs: [],
		stateMutability: "nonpayable",
	},
	{
		type: "function",
		name: "setViewingKey",
		inputs: [{ name: "_viewingKey", type: "bytes32" }],
		outputs: [],
		stateMutability: "nonpayable",
	},
	error("Keystore_AuthPolicyAlreadySet"),
] as const

export const ASP_REGISTRY_VIEWS_ABI = [
	{ type: "function", name: "latestASPRoot", inputs: [], outputs: [{ name: "_root", type: "uint256" }], stateMutability: "view" },
] as const

const uint256 = <const N extends string>(name: N) => ({ name, type: "uint256" }) as const

export const ENTRYPOINT_ABI = [
	{
		type: "function",
		name: "assets",
		inputs: [{ name: "_asset", type: "address" }],
		outputs: [
			{
				name: "_config",
				type: "tuple",
				components: [{ name: "enabled", type: "bool" }, uint256("minAmount"), uint256("vettingFeeBPS"), uint256("maxRelayFee")],
			},
		],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "deposit",
		inputs: [
			{
				name: "_proof",
				type: "tuple",
				components: [
					{ name: "pA", type: "uint256[2]" },
					{ name: "pB", type: "uint256[2][2]" },
					{ name: "pC", type: "uint256[2]" },
					{ name: "pubSignals", type: "uint256[4]" },
				],
			},
			{
				name: "_noteData",
				type: "tuple",
				components: [
					{ name: "hint", type: "bytes32" },
					{ name: "data", type: "bytes" },
				],
			},
			{ name: "_aspCiphertext", type: "bytes" },
		],
		outputs: [],
		stateMutability: "payable",
	},
] as const

export const ERC20_ABI = [
	{
		type: "function",
		name: "allowance",
		inputs: [
			{ name: "owner", type: "address" },
			{ name: "spender", type: "address" },
		],
		outputs: [{ name: "", type: "uint256" }],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "approve",
		inputs: [
			{ name: "spender", type: "address" },
			{ name: "amount", type: "uint256" },
		],
		outputs: [{ name: "", type: "bool" }],
		stateMutability: "nonpayable",
	},
] as const
