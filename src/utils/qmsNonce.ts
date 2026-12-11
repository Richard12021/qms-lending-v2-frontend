
import { JsonRpcProvider } from "ethers";

const CHAIN_ID = 19480;

const RPC_URL = import.meta.env.DEV
  ? "https://rpc.testnet.qms.finance"
  : new URL("/api/rpc", window.location.origin).href;

type WalletProvider = {
  request: (args: {
    method: string;
    params?: unknown[];
  }) => Promise<unknown>;
};

export type QMSNonceResult = {
  latestNonce: number;
  pendingNonce: number;
  walletNonce: number;
  recommendedNonce: number;
  mismatch: boolean;
  hasPendingTransactions: boolean;
};

function parseNonce(value: unknown): number {
  if (
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "bigint"
  ) {
    throw new Error("Invalid nonce response.");
  }

  if (typeof value === "string" && !value.trim()) {
    throw new Error("Empty nonce response.");
  }

  const nonce = Number(value);

  if (!Number.isSafeInteger(nonce) || nonce < 0) {
    throw new Error("Invalid nonce value.");
  }

  return nonce;
}

export async function checkQMSNonce(
  wallet: WalletProvider,
  address: string
): Promise<QMSNonceResult> {
  if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
    throw new Error("Invalid wallet address.");
  }


const provider = new JsonRpcProvider(
  RPC_URL,
  CHAIN_ID,
  {
    batchMaxCount: 1,
    cacheTimeout: -1,
  }
);


  try {
    const walletChain = await wallet.request({
      method: "eth_chainId",
    });

    if (parseNonce(walletChain) !== CHAIN_ID) {
      throw new Error("Please switch to QMS Testnet.");
    }

    const rpcChain = await provider.send(
      "eth_chainId",
      []
    );

    if (parseNonce(rpcChain) !== CHAIN_ID) {
      throw new Error("Unexpected QMS RPC network.");
    }

    const [latestRaw, pendingRaw, walletRaw] =
      await Promise.all([
        provider.send("eth_getTransactionCount", [
          address,
          "latest",
        ]),
        provider.send("eth_getTransactionCount", [
          address,
          "pending",
        ]),
        wallet.request({
          method: "eth_getTransactionCount",
          params: [address, "pending"],
        }),
      ]);

    const latestNonce = parseNonce(latestRaw);
    const pendingNonce = parseNonce(pendingRaw);
    const walletNonce = parseNonce(walletRaw);

    if (pendingNonce < latestNonce) {
      throw new Error("Inconsistent RPC nonce data.");
    }

    return {
      latestNonce,
      pendingNonce,
      walletNonce,
      recommendedNonce: pendingNonce,
      mismatch: walletNonce !== pendingNonce,
      hasPendingTransactions:
        pendingNonce > latestNonce,
    };
  } finally {
    provider.destroy();
  }
}

export function getFriendlyTransactionError(
  error: unknown
): string {
  const err = error as {
    code?: string | number;
    message?: string;
    shortMessage?: string;
    info?: {
      error?: {
        code?: string | number;
        message?: string;
      };
    };
  } | null;

  const code = err?.code;
  const nestedCode = err?.info?.error?.code;

  const message = [
    err?.message,
    err?.shortMessage,
    err?.info?.error?.message,
  ].filter(Boolean).join(" ").toLowerCase();

  if (
    code === 4001 ||
    code === "ACTION_REJECTED" ||
    nestedCode === 4001
  ) {
    return "Transaction cancelled in your wallet.";
  }

  if (
    code === "NONCE_EXPIRED" ||
    message.includes("nonce too low") ||
    message.includes("nonce too high") ||
    message.includes("invalid nonce")
  ) {
    return (
      "Wallet nonce mismatch. Please check the " +
      "recommended nonce before signing."
    );
  }

  if (
    code === "INSUFFICIENT_FUNDS" ||
    message.includes("insufficient funds")
  ) {
    return "Insufficient QMS balance to pay network fees.";
  }

  if (message.includes("stale oracle price")) {
    return "Oracle price temporarily unavailable.";
  }

  if (
    code === "NETWORK_ERROR" ||
    code === "TIMEOUT"
  ) {
    return (
      "QMS network verification unavailable. " +
      "Check your transaction status before retrying."
    );
  }

  if (code === "CALL_EXCEPTION") {
    return (
      "The contract rejected this operation. " +
      "Check your balance, allowance and position."
    );
  }

  if (
    code === -32603 ||
    nestedCode === -32603 ||
    code === "UNKNOWN_ERROR"
  ) {
    return (
      "Unable to verify transaction submission. " +
      "Check your wallet nonce and transaction history " +
      "before trying again."
    );
  }

  return (
    "Unable to complete the transaction. " +
    "Check your wallet and transaction status."
  );
}
