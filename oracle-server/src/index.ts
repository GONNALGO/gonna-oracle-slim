// index.ts — boot + routes (SPEC §2, §3). Hono app factory is exported for
// tests; main() performs the boot asserts and starts the HTTP listener.
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import algosdk from 'algosdk';
import { HttpChainClient, type ChainClient } from './chain.js';
import { configLogLine, loadConfig, resolveMnemonic, type OracleConfig } from './config.js';
import { signerFromMnemonic, type OracleSigner } from './sign.js';
import { openStore } from './store.js';
import { handleContinueReceipt, handleSignScore, handleVerdict, type Deps, type Reply } from './verify.js';
import { ReplayVerifier, scanReplayBundles } from './replay/replayer.js';
import { bytesEqual } from './util.js';

export interface AppDeps extends Deps {
  startedAt?: number;
}

function clientIp(c: Context): string {
  const fwd = c.req.header('x-forwarded-for');
  if (fwd) return fwd.split(',')[0]!.trim();
  return c.req.header('cf-connecting-ip') ?? 'unknown';
}

async function sendReply(c: Context, r: Reply): Promise<Response> {
  if (r.retryAfter != null && r.retryAfter > 0) c.header('Retry-After', String(r.retryAfter));
  return c.json(r.body, r.status as 200);
}

export function createApp(deps: AppDeps): Hono {
  const { cfg, chain, store } = deps;
  const startedAt = deps.startedAt ?? Date.now();
  const app = new Hono();

  app.use(
    '*',
    cors({
      origin: cfg.corsOrigins,
      allowMethods: ['GET', 'POST'],
      allowHeaders: ['Content-Type'],
      maxAge: 600,
    }),
  );

  // Uniform error surface: {error} and NEVER a stack trace (SPEC §3.5).
  // The cors() middleware sets Access-Control-Allow-Origin AFTER next(); when a
  // handler throws, control jumps here and that header is never applied, so the
  // browser reports a 500 as an opaque CORS/network failure and the real reason
  // is invisible in the console. Re-apply the header here so 500s are readable.
  app.onError((err, c) => {
    console.error('[oracle] handler error:', err instanceof Error ? err.message : String(err));
    const origin = c.req.header('origin');
    if (origin && cfg.corsOrigins.includes(origin)) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Vary', 'Origin');
    }
    return c.json({ error: 'internal error' }, 500);
  });

  app.get('/v1/health', (c) =>
    c.json({
      ok: true,
      network: cfg.network,
      appId: cfg.appId,
      oracleAddr: deps.signer.addr,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    }),
  );

  // v18.1.1 STAGE ORACLE (Prince: "gli utenti devono poter giocare sempre"):
  // the create-note stage commitment, server-side — the same scan the signer
  // trusts. Public on-chain data, no secrets. Mobile clients use this as the
  // AUTHORITATIVE stage source so a flaky indexer/poisoned cache on the phone
  // can never deal the wrong level (the STAGEIDX reject class dies here).
  app.get('/v1/stage/:cid', async (c) => {
    const limited = await rateGate(c, null);
    if (limited) return limited;
    const cid = Number(c.req.param('cid'));
    if (!Number.isInteger(cid) || cid < 0) return c.json({ error: 'bad cid' }, 400);
    const commit = await deps.chain.getStageForCid(cid);
    if (!commit) return c.json({ error: 'stage commitment unavailable' }, 503);
    return c.json({ cid, stage: commit.stage, source: commit.source });
  });

  // Fixed-window rate limit (SPEC §2/§3.2 rule 6): per IP AND per addr (when
  // the body carries one). Counted at entry so chain reads are protected.
  const rateGate = async (c: Context, addrKey: string | null): Promise<Response | null> => {
    const now = chain.now();
    const ip = clientIp(c);
    const hitIp = await store.rateHit('ip:' + ip, cfg.ratePerMinIp, now);
    if (!hitIp.allowed) {
      c.header('Retry-After', String(hitIp.retryAfter));
      return c.json({ error: 'rate limited (ip)' }, 429);
    }
    if (addrKey) {
      const hitAddr = await store.rateHit('addr:' + addrKey, cfg.ratePerMinAddr, now);
      if (!hitAddr.allowed) {
        c.header('Retry-After', String(hitAddr.retryAfter));
        return c.json({ error: 'rate limited (addr)' }, 429);
      }
    }
    return null;
  };

  const jsonBody = async (c: Context): Promise<unknown | null> => {
    try {
      return await c.req.json();
    } catch {
      return null;
    }
  };

  app.post('/v1/sign-score', async (c) => {
    const body = await jsonBody(c);
    const addr = body && typeof body === 'object' && typeof (body as Record<string, unknown>)['addr'] === 'string' ? ((body as Record<string, unknown>)['addr'] as string) : null;
    const limited = await rateGate(c, addr);
    if (limited) return limited;
    return sendReply(c, await handleSignScore(deps, body, clientIp(c)));
  });

  app.post('/v1/verdict', async (c) => {
    const limited = await rateGate(c, null);
    if (limited) return limited;
    return sendReply(c, await handleVerdict(deps, await jsonBody(c)));
  });

  app.post('/v1/continue/receipt', async (c) => {
    const body = await jsonBody(c);
    const addr = body && typeof body === 'object' && typeof (body as Record<string, unknown>)['addr'] === 'string' ? ((body as Record<string, unknown>)['addr'] as string) : null;
    const limited = await rateGate(c, addr);
    if (limited) return limited;
    return sendReply(c, await handleContinueReceipt(deps, body));
  });

  return app;
}

// ---------------------------------------------------------------------------
// boot asserts (SPEC §2): the derived oracle address MUST equal oracle_pub_key
// on-chain and the configured treasury MUST equal the global state — a
// mismatch means we would sign for the wrong app, so refuse to start.
// ---------------------------------------------------------------------------
export async function bootChecks(cfg: OracleConfig, chain: ChainClient, signer: OracleSigner): Promise<void> {
  const gs = await chain.getGlobalState();
  const derivedPk = algosdk.decodeAddress(signer.addr).publicKey;
  if (!bytesEqual(derivedPk, gs.oraclePubKey)) {
    throw new Error(
      `boot assert FAILED: derived oracle address does not match on-chain oracle_pub_key (app ${cfg.appId}) — refusing to start`,
    );
  }
  const onchainTreasury = algosdk.encodeAddress(gs.treasury);
  if (onchainTreasury !== cfg.treasuryAddr) {
    throw new Error(
      `boot assert FAILED: TREASURY_ADDR config (${cfg.treasuryAddr}) != on-chain treasury (${onchainTreasury}) — refusing to start`,
    );
  }
  if (gs.version !== 2) {
    throw new Error(`boot assert FAILED: on-chain version ${gs.version} != 2 (v2 box layout) — refusing to start`);
  }
  if (gs.gonnaAssetId !== cfg.gonnaAsaId) {
    console.error(`[oracle] WARN: GONNA_ASA_ID config (${cfg.gonnaAsaId}) != on-chain gonna_asset_id (${gs.gonnaAssetId})`);
  }
  // M2 boot assert (SPEC-m2 §6): with replay enforcement ON there must be at
  // least one pinned engine bundle to verify against — otherwise every
  // sign-score would 400. Recovery: REPLAY_ENFORCE=0 (see RUNBOOK).
  if (cfg.replayEnforce) {
    const n = scanReplayBundles(cfg.replayBundlesDir).size;
    if (n === 0) {
      throw new Error(
        `boot assert FAILED: REPLAY_ENFORCE=1 but no engine bundles in ${cfg.replayBundlesDir} — refusing to start (build one with scripts/build-replay-bundle.mjs <VER> or set REPLAY_ENFORCE=0 for recovery)`,
      );
    }
    console.error(`[oracle] replay bundles available: ${n} (${[...scanReplayBundles(cfg.replayBundlesDir).keys()].join(', ')})`);
  }
}

/**
 * Boot wrapper that survives a flaky/throttled node. A "boot assert FAILED"
 * is a real misconfiguration (wrong address/treasury/version, no bundles) and
 * stays fatal. Everything else is a transient upstream error (node 403/429/
 * timeout): we wait with exponential backoff and retry for a generous budget
 * instead of exiting — exiting is what let Render restart and re-hammer the
 * free node pool, turning a single 403 into an endless crash-loop.
 */
async function bootChecksResilient(cfg: OracleConfig, chain: ChainClient, signer: OracleSigner): Promise<void> {
  // Never gives up: a free node that is down or over quota recovers on its own,
  // and the service must recover with it (no crash loop, no manual redeploy).
  // Quota/403 waits are long so we do not burn the daily allowance.
  for (let attempt = 1; ; attempt++) {
    try {
      await bootChecks(cfg, chain, signer);
      return;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('boot assert FAILED')) throw e; // real misconfig — fatal
      const quota = /status 403|status 429|quota/i.test(msg);
      const wait = quota
        ? Math.min(15 * 60_000, 60_000 * 2 ** Math.min(attempt - 1, 4)) // 1m,2m,4m,8m,15m…
        : Math.min(120_000, 5_000 * 2 ** Math.min(attempt - 1, 5));
      console.error(
        `[oracle] boot: transient upstream error (attempt ${attempt}): ${msg} — retry in ${Math.round(wait / 1000)}s (NOT exiting)`,
      );
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  // The mnemonic comes from ORACLE_MNEMONIC_FILE (0600, mounted secret —
  // preferred) or the ORACLE_MNEMONIC env fallback. It is never logged,
  // never returned by the API, never written to the DB.
  const mnemonic = resolveMnemonic(cfg);
  const signer = signerFromMnemonic(mnemonic);
  // Store opened BEFORE the chain clients so each one gets a durable kv-backed
  // stage cache (resume from watermark instead of re-scanning from genesis).
  const store = await openStore(cfg); // turso when configured, else local SQLite
  // v3 flip: one chain client per served app (primary = cfg.appId). Legacy
  // v2.1 cards keep settling through the same instance.
  // Bind the port FIRST: Render kills services that never open one. Until the
  // chain answers, every route returns 503 "booting" and the boot keeps retrying.
  let current: (req: Request) => Response | Promise<Response> = () =>
    new Response(JSON.stringify({ ok: false, status: 'booting' }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'retry-after': '60' },
    });
  serve({ fetch: (req: Request) => current(req), port: cfg.port }, (info) => {
    console.error(`[oracle] listening (booting) port=${info.port}`);
  });
  const chains = new Map<number, HttpChainClient>();
  for (const id of cfg.appIds) {
    const ch = new HttpChainClient({
      algodUrl: cfg.algodUrl,
      indexerUrl: cfg.indexerUrl,
      appId: id,
      treasuryAddr: cfg.treasuryAddr,
      algodToken: cfg.algodToken,
      indexerToken: cfg.indexerToken,
      tokenHeader: cfg.nodeTokenHeader,
      cacheKV: {
        get: () => Promise.resolve(store.kvGet(`stagecache:${id}`)),
        set: (v: string) => Promise.resolve(store.kvSet(`stagecache:${id}`, v)),
      },
    });
    // Resilient boot: a real config mismatch ("boot assert FAILED") is fatal
    // and exits. A transient upstream error (node 403/429/timeout) must NOT
    // exit — exiting makes Render restart and re-hammer the node, turning one
    // hiccup into a permanent crash-loop. We wait and retry in-process instead.
    await bootChecksResilient(cfg, ch, signer);
    chains.set(id, ch);
  }
  const chain = chains.get(cfg.appId)!;
  // SEV-2b warnings (M-1): receipts on ephemeral local storage do not survive
  // a redeploy on the free tier. Mainnet should set TURSO_URL/TURSO_AUTH_TOKEN.
  if (!cfg.tursoUrl) {
    console.error('[oracle] WARN: TURSO_URL not set — receipts live on local/ephemeral storage (SEV-2b). A redeploy wipes them; consumed receipts could be re-registered. Set TURSO_URL/TURSO_AUTH_TOKEN (Turso free tier) for durable receipts.');
  }
  const receiptsAtBoot = await store.receiptCount();
  if (cfg.replayEnforce && receiptsAtBoot === 0) {
    console.error('[oracle] WARN: receipts table is EMPTY at cold boot with REPLAY_ENFORCE=1 — fresh DB (or a wiped one): continue receipts issued before this boot are unknown to this instance.');
  }
  // Defensive reconciliation (works even without Turso): compare on-chain
  // continue payments to the receipts table — a gap means a DB wipe.
  try {
    const onChain = await chain.countContinuePayments();
    if (onChain == null) {
      console.error('[oracle] WARN: continue reconciliation scan failed (indexer) — cannot compare on-chain vs DB receipts');
    } else if (onChain > receiptsAtBoot) {
      console.error(`[oracle] WARN: continue reconciliation MISMATCH — on-chain payments=${onChain} > DB receipts=${receiptsAtBoot}: possible DB wipe (SEV-2b). Investigate before trusting receipt state.`);
    } else {
      console.error(`[oracle] continue reconciliation ok: on-chain=${onChain} db=${receiptsAtBoot}`);
    }
  } catch (e) {
    console.error('[oracle] WARN: continue reconciliation error:', e instanceof Error ? e.message : String(e));
  }
  const replay = cfg.replayEnforce
    ? new ReplayVerifier({ bundlesDir: cfg.replayBundlesDir, timeoutMs: cfg.replayTimeoutMs })
    : undefined;
  const app = createApp({ cfg, chain, chains, store, signer, replay });
  current = app.fetch;
  console.log(`[oracle] ready addr=${signer.addr} ${configLogLine(cfg)} listening=${cfg.port}`);
}

const isMain = process.argv[1] != null && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  main().catch((err) => {
    console.error('[oracle] fatal:', err instanceof Error ? err.message : String(err));
    // TEMP DIAGNOSTIC (403 hunt): full stack + any status/body the error carries.
    try {
      const e = err as { stack?: unknown; status?: unknown; response?: { status?: unknown; headers?: unknown; body?: unknown; text?: unknown } };
      console.error('[oracle-diag] fatal-stack:', String(e?.stack ?? '').slice(0, 1200));
      console.error(
        '[oracle-diag] fatal-status:', String(e?.status ?? e?.response?.status ?? '?'),
        'headers=', JSON.stringify(e?.response?.headers ?? null)?.slice(0, 600),
        'body=', String(e?.response?.body ?? e?.response?.text ?? '').slice(0, 400),
      );
    } catch {
      /* diagnostic must never break exit */
    }
    process.exit(1);
  });
}
