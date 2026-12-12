import { useEffect, useState, useRef } from "react";
import { Contract, Interface, JsonRpcProvider } from "ethers";
import { QMS_LENDING_POOL_ADDRESS, QMS_LENDING_POOL_CHAIN_ID } from "../contracts/lendingPoolConfig";
import { QMS_TOKENS } from "./useQMSWallet";

const DEPLOYMENT_BLOCK = 94571;
const EVENT_ABI = [
  "event Supplied(address indexed user,address indexed token,uint256 amount)",
  "event Withdrawn(address indexed user,address indexed token,uint256 amount)",
  "event CollateralDeposited(address indexed user,address indexed token,uint256 amount)",
  "event CollateralWithdrawn(address indexed user,address indexed token,uint256 amount)",
  "event Borrowed(address indexed user,address indexed token,uint256 amount)",
  "event Repaid(address indexed user,address indexed token,uint256 amount)",
  "event Liquidated(address indexed liquidator,address indexed borrower,address indexed debtToken,address collateralToken,uint256 repaidAmount,uint256 seizedCollateral)",
];
const POSITION_ABI = [
  "function suppliedBalances(address,address) view returns (uint256)",
  "function collateralBalances(address,address) view returns (uint256)",
  "function debtBalances(address,address) view returns (uint256)",
];
const iface = new Interface(EVENT_ABI);
const topics = EVENT_ABI.map(fragment => iface.getEvent(fragment.slice(6, fragment.indexOf("(")))!.topicHash);
export type GrowthDay = { date: string; total: number; daily: number };
export type AnalyticsData = { totalUsers: number; activePositions: number; newToday: number; growth: GrowthDay[]; indexedBlock: number };

const KEY = `v2:${QMS_LENDING_POOL_CHAIN_ID}:${QMS_LENDING_POOL_ADDRESS.toLowerCase()}:${DEPLOYMENT_BLOCK}`;
type EventDay = { user: string; day: string };
type Cache = { block: number; hash: string; events: EventDay[]; snapshot: AnalyticsData | null };
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function storage(mode: IDBTransactionMode, value?: Cache): Promise<Cache | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('qms-analytics-v2', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('checkpoints');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Analytics storage blocked'));
  });
  try {
    return await new Promise<Cache | undefined>((resolve, reject) => {
      const tx = db.transaction('checkpoints', mode);
      const store = tx.objectStore('checkpoints');
      const req = mode === 'readonly' ? store.get(KEY) : store.put(value, KEY);
      tx.oncomplete = () => resolve(mode === 'readonly' ? req.result as Cache | undefined : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
const dayOf = (timestamp: number) => new Date(timestamp * 1000).toISOString().slice(0,10);
export function useProtocolAnalytics(enabled = true) {
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [cached, setCached] = useState(false);
  const [storageWarning, setStorageWarning] = useState(false);
  const trigger = useRef<() => void>(() => {});
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false, running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checkpoint: Cache | undefined;
    let loaded = false;
    const save = async (value: Cache) => {
      try { await storage('readwrite', value); }
      catch { if (!cancelled) setStorageWarning(true); }
    };
    const run = async () => {
      if (running || cancelled) return;
      running = true;
      clearTimeout(timer);
      setLoading(true); setError(null); setProgress(null);
      let provider: JsonRpcProvider | undefined;
      try {
        if (!loaded) {
          loaded = true;
          try { checkpoint = await storage('readonly'); }
          catch { if (!cancelled) setStorageWarning(true); }
          if (cancelled) return;
          if (checkpoint?.snapshot) { setData(checkpoint.snapshot); setCached(true); }
        }
        const url = import.meta.env.DEV ? 'https://rpc.testnet.qms.finance' : new URL('/api/rpc', window.location.origin).href;
        provider = new JsonRpcProvider(url, QMS_LENDING_POOL_CHAIN_ID, {batchMaxCount:1, cacheTimeout:-1});
        const network = await provider.getNetwork();
        if (network.chainId !== BigInt(QMS_LENDING_POOL_CHAIN_ID)) throw new Error('Wrong analytics network');
        const finalized = await provider.getBlock('finalized');
        if (!finalized?.hash || finalized.number < DEPLOYMENT_BLOCK) throw new Error('Finalized block unavailable');
        const latest = finalized.number;
        if (checkpoint) {
          const canonical = checkpoint.block <= latest ? await provider.getBlock(checkpoint.block) : null;
          if (!canonical || canonical.hash !== checkpoint.hash || checkpoint.block < DEPLOYMENT_BLOCK) {
            checkpoint = undefined;
            if (!cancelled) { setData(null); setCached(false); }
          }
        }
        if (cancelled) return;
        const events = [...(checkpoint?.events ?? [])];
        const snapshot = checkpoint?.snapshot ?? null;
        const start = (checkpoint?.block ?? DEPLOYMENT_BLOCK - 1) + 1;
        for (let from = start; from <= latest; from += 100) {
          if (cancelled) return;
          const to = Math.min(from + 99, latest);
          const logs = await provider.getLogs({address:QMS_LENDING_POOL_ADDRESS, fromBlock:from, toBlock:to, topics:[topics]});
          const times = new Map<number,string>();
          const batch: EventDay[] = [];
          for (const log of logs.sort((a,b)=>a.blockNumber-b.blockNumber || a.index-b.index)) {
            const parsed = iface.parseLog(log);
            if (!parsed) throw new Error('Unknown analytics event');
            let day = times.get(log.blockNumber);
            if (!day) {
              const block = await provider.getBlock(log.blockNumber);
              if (!block || block.hash !== log.blockHash) throw new Error('Event block mismatch');
              day = dayOf(block.timestamp); times.set(log.blockNumber, day);
            }
            batch.push({user:String(parsed.name === 'Liquidated' ? parsed.args.borrower : parsed.args.user).toLowerCase(),day});
          }
          const end = await provider.getBlock(to);
          if (!end?.hash) throw new Error('Checkpoint block unavailable');
          if (cancelled) return;
          events.push(...batch);
          checkpoint = {block:to, hash:end.hash, events:[...events], snapshot};
          await save(checkpoint);
          if (cancelled) return;
          setProgress(Math.floor(100*(to-DEPLOYMENT_BLOCK+1)/(latest-DEPLOYMENT_BLOCK+1)));
          await pause(150);
        }
        const first = new Map<string,number>();
        const seen = new Set<string>();
        const daily = new Map<string,Set<string>>();
        for (const e of events) {
          if (!daily.has(e.day)) daily.set(e.day,new Set());
          daily.get(e.day)!.add(e.user);
          if (!seen.has(e.user)) { seen.add(e.user); first.set(e.day,(first.get(e.day)??0)+1); }
        }
        const today = dayOf(finalized.timestamp);
        const date = new Date(today+'T00:00:00Z'); date.setUTCDate(date.getUTCDate()-89);
        let total = 0;
        for (const [d,n] of first) if (d < date.toISOString().slice(0,10)) total += n;
        const growth: GrowthDay[] = [];
        for (let i=0;i<90;i++) {
          const d = date.toISOString().slice(0,10); total += first.get(d)??0;
          growth.push({date:d,total,daily:daily.get(d)?.size??0}); date.setUTCDate(date.getUTCDate()+1);
        }
        // Active counts alone cannot identify those wallets, so retain full reads
        // for changed snapshots; unchanged finalized block can reuse the snapshot.
        let activePositions = 0;
        if (snapshot?.indexedBlock === latest) activePositions = snapshot.activePositions;
        else {
          const contract = new Contract(QMS_LENDING_POOL_ADDRESS, POSITION_ABI, provider);
          for (const user of seen) {
            if (cancelled) return;
            for (const token of QMS_TOKENS) {
              const values = await Promise.all(['suppliedBalances','collateralBalances','debtBalances'].map(method => contract[method](user,token.address,{blockTag:latest}) as Promise<bigint>));
              if (values.some(v=>v>0n)) { activePositions++; break; }
            }
          }
        }
        const canonical = await provider.getBlock(latest);
        if (canonical?.hash !== finalized.hash) throw new Error('Finalized block changed');
        if (cancelled) return;
        const result = {totalUsers:seen.size,activePositions,newToday:first.get(today)??0,growth,indexedBlock:latest};
        checkpoint = {block:latest,hash:finalized.hash,events,snapshot:result};
        setData(result); setCached(false); await save(checkpoint);
      } catch (e) {
        if (!cancelled) { setError(e instanceof Error ? e.message : String(e)); setCached(true); }
      } finally {
        provider?.destroy(); running = false;
        if (!cancelled) { setLoading(false); timer = setTimeout(()=>void run(),30000); }
      }
    };
    trigger.current = () => void run();
    void run();
    return () => { cancelled = true; clearTimeout(timer); trigger.current = ()=>{}; };
  }, [enabled]);
  return {data,loading,error,progress,cached,storageWarning,refresh:()=>trigger.current()};
}
