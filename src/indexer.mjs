import { createPublicClient, http, parseAbiItem } from 'viem'
import { claimedWallets } from './metrics.mjs'
import { celo } from 'viem/chains'

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')

export function makeClient(rpc) {
  return createPublicClient({ chain: celo, transport: http(rpc, { retryCount: 5, retryDelay: 500, batch: { batchSize: 50, wait: 10 } }) })
}

// First block at or after a unix timestamp (binary search; Celo blocks are ~1s).
export async function blockAtOrAfter(client, ts) {
  let lo = 1n
  let hi = await client.getBlockNumber()
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    const b = await client.getBlock({ blockNumber: mid })
    if (Number(b.timestamp) < ts) lo = mid + 1n
    else hi = mid
  }
  return lo
}

// getLogs over a range, halving the window when the RPC rejects it as too large.
async function getLogsAdaptive(client, params, from, to) {
  try {
    return await client.getLogs({ ...params, fromBlock: from, toBlock: to })
  } catch (e) {
    if (to <= from) throw e
    const mid = (from + to) / 2n
    return [
      ...(await getLogsAdaptive(client, params, from, mid)),
      ...(await getLogsAdaptive(client, params, mid + 1n, to)),
    ]
  }
}

export async function indexProject({ db, client, cfg, key, project, log = console.log }) {
  const addrs = Object.values(project.contracts).map((a) => a.toLowerCase())
  const addrSet = new Set(addrs.map((a) => a.toLowerCase()))
  const head = await client.getBlockNumber()
  const cur = db.prepare('SELECT last_block FROM cursor WHERE project = ?').get(key)
  let from = cur
    ? BigInt(cur.last_block) + 1n
    : await blockAtOrAfter(client, Math.floor(new Date(project.startDate).getTime() / 1000))
  const STEP = 5_000n // Forno rejects getLogs ranges above 5000 blocks
  const PARALLEL = 8n

  const insLog = db.prepare('INSERT OR IGNORE INTO logs VALUES (?,?,?,?,?,?,?,?,?,?)')
  const insFlow = db.prepare('INSERT OR IGNORE INTO gd_flows VALUES (?,?,?,?,?,?,?,?)')
  const setCur = db.prepare('INSERT INTO cursor VALUES (?,?) ON CONFLICT(project) DO UPDATE SET last_block = excluded.last_block')
  const gd = cfg.gdToken.toLowerCase()

  while (from <= head) {
    // Fetch PARALLEL consecutive windows at once, then write them in order so the cursor stays contiguous.
    const windows = []
    for (let i = 0n; i < PARALLEL && from + i * STEP <= head; i++) {
      const a = from + i * STEP
      windows.push([a, a + STEP - 1n > head ? head : a + STEP - 1n])
    }
    const fetched = await Promise.all(windows.map(async ([a, b]) => {
      const [own, inbound, outbound] = await Promise.all([
        getLogsAdaptive(client, { address: addrs }, a, b),
        getLogsAdaptive(client, { address: gd, event: TRANSFER, args: { to: addrs } }, a, b),
        getLogsAdaptive(client, { address: gd, event: TRANSFER, args: { from: addrs } }, a, b),
      ])
      return { own, inbound, outbound }
    }))
    db.exec('BEGIN')
    for (const { own, inbound, outbound } of fetched) {
      for (const l of own) {
        insLog.run(key, Number(l.blockNumber), l.logIndex, l.transactionHash, l.address.toLowerCase(),
          l.topics[0] ?? null, l.topics[1] ?? null, l.topics[2] ?? null, l.topics[3] ?? null, l.data)
      }
      for (const [list, dir] of [[inbound, 'in'], [outbound, 'out']]) {
        for (const l of list) {
          const { from: f, to: t, value } = l.args
          const contract = (dir === 'in' ? t : f).toLowerCase()
          const wallet = (dir === 'in' ? f : t).toLowerCase()
          if (addrSet.has(wallet)) continue // contract-to-contract moves are not player activity
          insFlow.run(key, Number(l.blockNumber), l.logIndex, l.transactionHash, contract, wallet, dir, value.toString())
        }
      }
    }
    const last = windows[windows.length - 1][1]
    setCur.run(key, Number(last))
    db.exec('COMMIT')
    if (Number((last - (cur ? BigInt(cur.last_block) : 0n)) / STEP) % 20 < Number(PARALLEL)) log(`[${key}] indexed to block ${last} / ${head}`)
    from = last + 1n
  }
  await indexRevenueWallets({ db, client, cfg, key, project, head, log })
  await syncPrograms({ db, key, project, log })
  await syncGroups({ db, key, project, log })
  await fillBlockTimes({ db, client, key, log })
  await indexTxSenders({ db, client, key, project, log })
}

// G$ received by the project's revenue wallets (wallets that are not game contracts, such as the
// withdrawal-fee treasury). Runs on its own cursor so adding a wallet backfills it from `since`
// without re-indexing the game contracts.
async function indexRevenueWallets({ db, client, cfg, key, project, head, log }) {
  const wallets = Object.entries(project.revenueWallets ?? {})
  if (!wallets.length) return
  const addrs = wallets.map(([a]) => a.toLowerCase())
  const earliest = wallets.map(([, w]) => w.since ?? project.startDate).sort()[0]
  const curKey = `${key}#revenue`
  const cur = db.prepare('SELECT last_block FROM cursor WHERE project = ?').get(curKey)
  let from = cur
    ? BigInt(cur.last_block) + 1n
    : await blockAtOrAfter(client, Math.floor(new Date(earliest).getTime() / 1000))
  const STEP = 5_000n
  const PARALLEL = 8n
  const ins = db.prepare('INSERT OR IGNORE INTO revenue_flows VALUES (?,?,?,?,?,?,?,?)')
  const setCur = db.prepare('INSERT INTO cursor VALUES (?,?) ON CONFLICT(project) DO UPDATE SET last_block = excluded.last_block')
  const gd = cfg.gdToken.toLowerCase()
  let rounds = 0
  while (from <= head) {
    const windows = []
    for (let i = 0n; i < PARALLEL && from + i * STEP <= head; i++) {
      const a = from + i * STEP
      windows.push([a, a + STEP - 1n > head ? head : a + STEP - 1n])
    }
    const fetched = (await Promise.all(windows.map(([a, b]) =>
      getLogsAdaptive(client, { address: gd, event: TRANSFER, args: { to: addrs } }, a, b)))).flat()
    // The log does not say who sent the tx, and that is what separates an app-charged fee
    // (relay-sent) from someone transferring G$ to the wallet by hand.
    const sender = new Map()
    for (const h of [...new Set(fetched.map((l) => l.transactionHash))]) {
      sender.set(h, (await client.getTransaction({ hash: h })).from.toLowerCase())
    }
    db.exec('BEGIN')
    for (const l of fetched) {
      ins.run(key, Number(l.blockNumber), l.logIndex, l.transactionHash,
        l.args.to.toLowerCase(), l.args.from.toLowerCase(), l.args.value.toString(), sender.get(l.transactionHash))
    }
    const last = windows[windows.length - 1][1]
    setCur.run(curKey, Number(last))
    db.exec('COMMIT')
    if (++rounds % 20 === 0) log(`[${key}] revenue wallets indexed to block ${last} / ${head}`)
    from = last + 1n
  }
}

// Timestamps for every block that has a project log or flow.
// The sender of every transaction since the season window opened (GoodData counts from
// project.season.start). Logs don't carry it, so it's one getTransaction per new tx.
async function indexTxSenders({ db, client, key, project, log }) {
  const since = project.season?.start ? Math.floor(new Date(project.season.start + 'T00:00:00Z').getTime() / 1000) : 0
  const missing = db.prepare(
    `SELECT tx_hash, MIN(block) AS block FROM (
       SELECT l.tx_hash, l.block FROM logs l JOIN blocks b ON b.block = l.block WHERE l.project = ? AND b.ts >= ?
       UNION ALL
       SELECT f.tx_hash, f.block FROM gd_flows f JOIN blocks b ON b.block = f.block WHERE f.project = ? AND b.ts >= ?
     ) t
     WHERE NOT EXISTS (SELECT 1 FROM tx_senders s WHERE s.project = ? AND s.tx_hash = t.tx_hash)
     GROUP BY tx_hash LIMIT 20000`,
  ).all(key, since, key, since, key)
  if (!missing.length) return
  const ins = db.prepare('INSERT OR IGNORE INTO tx_senders VALUES (?,?,?,?)')
  const PAR = 12
  for (let i = 0; i < missing.length; i += PAR) {
    const batch = missing.slice(i, i + PAR)
    const got = await Promise.all(batch.map(async (m) => {
      try { return [m, (await client.getTransaction({ hash: m.tx_hash })).from.toLowerCase()] } catch { return [m, null] }
    }))
    db.exec('BEGIN')
    for (const [m, from] of got) if (from) ins.run(key, m.tx_hash, from, m.block)
    db.exec('COMMIT')
    if ((i / PAR) % 100 === 0) log(`[${key}] tx senders ${Math.min(i + PAR, missing.length)} / ${missing.length}`)
  }
}

async function fillBlockTimes({ db, client, key, log }) {
  const need = db.prepare(`
    SELECT block FROM (
      SELECT block FROM logs WHERE project = ? UNION SELECT block FROM gd_flows WHERE project = ?
      UNION SELECT block FROM revenue_flows WHERE project = ?
    ) WHERE block NOT IN (SELECT block FROM blocks)`).all(key, key, key).map((r) => BigInt(r.block))
  const ins = db.prepare('INSERT OR IGNORE INTO blocks VALUES (?,?)')
  for (let i = 0; i < need.length; i += 200) {
    const batch = await Promise.all(need.slice(i, i + 200).map((n) => client.getBlock({ blockNumber: n })))
    db.exec('BEGIN')
    for (const b of batch) ins.run(Number(b.number), Number(b.timestamp))
    db.exec('COMMIT')
    if ((i / 200) % 5 === 0) log(`[${key}] block times ${i}/${need.length}`)
  }
}

const IDENTITY_ABI = [parseAbiItem('function getWhitelistedRoot(address) view returns (address)')]
const ZERO = '0x0000000000000000000000000000000000000000'

// Live whitelist state for every wallet seen. Always a snapshot: GoodDollar un-whitelists over time.
export async function checkVerified({ db, client, cfg, key, project, log = console.log }) {
  // Players are decided by (character claimed AND whitelisted), so check every claimant, plus G$ movers for context.
  const flowWallets = db.prepare('SELECT DISTINCT wallet FROM gd_flows WHERE project = ?').all(key).map((r) => r.wallet)
  const wallets = [...new Set([...claimedWallets(db, key, project), ...flowWallets])]
  const up = db.prepare('INSERT INTO verified VALUES (?,?,?) ON CONFLICT(wallet) DO UPDATE SET is_verified = excluded.is_verified, checked_at = excluded.checked_at')
  const now = Math.floor(Date.now() / 1000)
  for (let i = 0; i < wallets.length; i += 200) {
    const slice = wallets.slice(i, i + 200)
    const res = await client.multicall({
      allowFailure: true,
      contracts: slice.map((w) => ({ address: cfg.identity, abi: IDENTITY_ABI, functionName: 'getWhitelistedRoot', args: [w] })),
    })
    db.exec('BEGIN')
    res.forEach((r, j) => {
      if (r.status === 'success') up.run(slice[j], r.result.toLowerCase() !== ZERO ? 1 : 0, now)
    })
    db.exec('COMMIT')
    log(`[${key}] verified check ${Math.min(i + 200, wallets.length)}/${wallets.length}`)
  }
}

// Season and referral-campaign ids, from the project's public list plus any listed in config. A failed fetch
// keeps what was stored last time, so one API hiccup never unlabels prizes.
// Groups live in the Valor database, so they come from its public API. A failed fetch keeps the last snapshot.
async function syncGroups({ db, key, project, log }) {
  const url = project.groups?.url
  if (!url) return
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json()
    if (!Array.isArray(body.groups)) throw new Error('no groups array')
    const groups = body.groups.map((g) => ({ slug: g.slug, name: g.name, members: g.members ?? 0, playing: g.playing ?? 0 }))
    db.prepare(`INSERT INTO groups_snapshot VALUES (?,?,?) ON CONFLICT(project) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at`)
      .run(key, JSON.stringify(groups), Math.floor(Date.now() / 1000))
  } catch (e) {
    log(`[${key}] groups: could not fetch ${url} (${e.message}); keeping the last snapshot`)
  }
}

async function syncPrograms({ db, key, project, log }) {
  const cfg = project.prizePrograms
  if (!cfg) return
  const up = db.prepare(`INSERT INTO programs VALUES (?,?,?,?,?,?)
    ON CONFLICT(project, kind, id) DO UPDATE SET name = excluded.name, starts_at = excluded.starts_at, ends_at = excluded.ends_at`)
  const rows = [...(cfg.known ?? [])]
  if (cfg.url) {
    try {
      const res = await fetch(cfg.url, { signal: AbortSignal.timeout(15_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = await res.json()
      for (const s of body.seasons ?? []) rows.push({ kind: 'season', id: s.id, name: s.name, startsAt: s.starts_at, endsAt: s.ends_at })
      for (const c of body.referral_campaigns ?? []) rows.push({ kind: 'referralCampaign', id: c.id, name: c.name, startsAt: c.starts_at, endsAt: c.ends_at })
    } catch (e) {
      log(`[${key}] prize programs: could not fetch ${cfg.url} (${e.message}); using stored and configured ones`)
    }
  }
  for (const r of rows) up.run(key, r.kind, r.id.toLowerCase(), r.name, r.startsAt ?? null, r.endsAt ?? null)
}
