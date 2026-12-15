import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { decodeEventLog, getEventSelector, keccak256, toBytes } from 'viem'

const DAY = 86400
const ZERO = '0x0000000000000000000000000000000000000000'
const dir = path.dirname(fileURLToPath(import.meta.url))

const gd = (wei) => Number(BigInt(wei) / 10n ** 15n) / 1000 // wei -> G$ (3dp)
const dayKey = (ts) => new Date(ts * 1000).toISOString().slice(0, 10)
const weekKey = (ts) => Math.floor((ts + 3 * DAY) / (7 * DAY)) // weeks start Monday (epoch day 0 was a Thursday)
const weekStart = (wk) => dayKey(wk * 7 * DAY - 3 * DAY)
const tsOf = (d) => Math.floor(new Date(d + 'T00:00:00Z').getTime() / 1000)

export function loadAbis(project) {
  const byAddr = new Map()
  for (const [name, addr] of Object.entries(project.contracts)) {
    const file = project.abis?.[name]
    if (!file) continue
    const raw = JSON.parse(readFileSync(path.join(dir, '..', 'abis', `${file}.abi.json`), 'utf8'))
    byAddr.set(addr.toLowerCase(), { name, abi: Array.isArray(raw) ? raw : raw.abi })
  }
  return byAddr
}

// topic0 of an event, used to find wallets without decoding every log
export function selectorOf(abi, eventName) {
  return getEventSelector(abi.find((x) => x.type === 'event' && x.name === eventName))
}

export function claimedWallets(db, key, project) {
  const abis = loadAbis(project)
  const rec = [...abis.entries()].find(([, v]) => v.name === 'ValorGameRecord')
  if (!rec) return []
  const sel = selectorOf(rec[1].abi, 'CharacterClaimed')
  return db.prepare('SELECT DISTINCT topic1 FROM logs WHERE project = ? AND address = ? AND topic0 = ?')
    .all(key, rec[0], sel).map((r) => '0x' + r.topic1.slice(26))
}

// Decode every stored log once. Unknown or undecodable logs are skipped.
function decodeAll(db, key, project) {
  const abis = loadAbis(project)
  const rows = db.prepare(`
    SELECT l.address, l.tx_hash, l.topic0, l.topic1, l.topic2, l.topic3, l.data, b.ts
    FROM logs l JOIN blocks b ON b.block = l.block WHERE l.project = ? ORDER BY l.block, l.log_index`).all(key)
  const out = []
  for (const r of rows) {
    const c = abis.get(r.address)
    if (!c) continue
    const topics = [r.topic0, r.topic1, r.topic2, r.topic3].filter(Boolean)
    try {
      const ev = decodeEventLog({ abi: c.abi, data: r.data, topics })
      out.push({ contract: c.name, event: ev.eventName, args: ev.args, ts: r.ts, tx: r.tx_hash })
    } catch { /* not in ABI */ }
  }
  return out
}

export function buildMetrics(db, key, project, now = Math.floor(Date.now() / 1000)) {
  const startTs = tsOf(project.startDate)
  const contractSet = new Set(Object.values(project.contracts).map((a) => a.toLowerCase()))
  const excluded = new Map(Object.entries(project.excludeWallets ?? {}).map(([a, l]) => [a.toLowerCase(), l]))
  const events = decodeAll(db, key, project)

  // Pool funders are team wallets, never players: exclude them automatically and say so.
  for (const e of events) {
    if (e.event === 'FundsDeposited') {
      const w = e.args.from.toLowerCase()
      if (!excluded.has(w)) excluded.set(w, 'pool funder (auto: FundsDeposited)')
    }
  }
  const isPlayerish = (w) => w && w !== ZERO && !contractSet.has(w) && !excluded.has(w)

  // ---- who is a player: claimed a character AND currently GoodDollar-verified
  const claimTs = new Map() // wallet -> first claim ts
  for (const e of events) {
    if (e.event !== 'CharacterClaimed') continue
    const w = e.args.player.toLowerCase()
    if (isPlayerish(w) && !claimTs.has(w)) claimTs.set(w, e.ts)
  }
  // Drop wallets whose FIRST claim fell inside a known bot-signup window (same rule Dune's onboarded_users uses).
  const windows = (project.excludeClaimWindows ?? []).map((x) => [Date.parse(x.from) / 1000, Date.parse(x.to) / 1000])
  let spikeClaims = 0
  for (const [w, ts] of [...claimTs]) if (windows.some(([a, b]) => ts >= a && ts <= b)) { claimTs.delete(w); spikeClaims++ }
  const ver = new Map(db.prepare('SELECT wallet, is_verified, checked_at FROM verified').all().map((r) => [r.wallet, r]))
  const verifiedAt = Math.max(0, ...[...ver.values()].map((v) => v.checked_at))
  // A player counts from the later of: character claimed, GoodDollar verification recorded on-chain
  // (VerificationRecorded). Wallets verified before the event existed fall back to their claim time.
  const verTs = new Map()
  for (const e of events) {
    if (e.event !== 'VerificationRecorded') continue
    const w = e.args.wallet.toLowerCase()
    if (!verTs.has(w)) verTs.set(w, e.ts)
  }
  // Verified = GoodDollar verification was recorded on-chain by Valor, OR the wallet is whitelisted right now.
  // The live whitelist alone undercounts: GoodDollar lapses whitelists within days, so people who did verify drop out.
  // VerificationRecorded only exists since 2026-08-26; earlier verifications are only visible if still whitelisted.
  const isVerified = (w) => verTs.has(w) || ver.get(w)?.is_verified === 1
  // PLAYER = created a character (bot-spike claims excluded). Valor only lets verified humans in, so this is
  // the same figure Dune reports as onboarded_users. `verifiedNow` is tracked separately because the live
  // whitelist lapses and the on-chain verification record only exists since 2026-08-26.
  const players = new Set(claimTs.keys())
  const verifiedPlayers = new Set([...players].filter(isVerified))
  const playerSince = (w) => claimTs.get(w) // dated by character claim, as Dune does

  // ---- activity: every event a real wallet takes part in (played, bought, earned, sent or received G$)
  const act = [] // {w, ts}
  const push = (w, ts) => { w = w?.toLowerCase(); if (isPlayerish(w)) act.push({ w, ts }) }
  for (const e of events) {
    const a = e.args
    switch (e.event) {
      case 'AttemptStarted':
        // telegram_join is the player proving they are in the Telegram group, not playing.
        if (a.mode !== 'telegram_join') push(a.player, e.ts)
        break
      case 'CharacterClaimed': case 'RankUp': case 'RewardDistributed': case 'DailyClaimDistributed': case 'BountyDistributed':
        push(a.player, e.ts); break
      case 'BattleRecorded': push(a.winner, e.ts); push(a.loser, e.ts); break
      case 'ItemPurchased': push(a.buyer, e.ts); break
      case 'ResalePurchased': push(a.buyer, e.ts); push(a.seller, e.ts); break
      case 'ResaleListed': push(a.seller, e.ts); break
      case 'TransferSingle': case 'TransferBatch': push(a.from, e.ts); push(a.to, e.ts); break
    }
  }
  const flows = db.prepare(`
    SELECT f.contract, f.wallet, f.direction, f.amount, f.tx_hash, f.log_index, b.ts
    FROM gd_flows f JOIN blocks b ON b.block = f.block WHERE f.project = ?`).all(key)
  for (const f of flows) push(f.wallet, f.ts)

  // ---- transactions (every tx that touched a project contract, relay-sent included)
  const txTs = new Map()
  for (const e of events) if (!txTs.has(e.tx)) txTs.set(e.tx, e.ts)
  for (const f of flows) if (!txTs.has(f.tx_hash)) txTs.set(f.tx_hash, f.ts)

  // ---- duels: label stake and settlement flows before anything else counts them
  // Duel stakes are escrowed in a reward pool and settled out of it, so on-chain they look like player spend
  // going in and rewards coming out. They are neither: a stake is a player's own money at risk, and a settlement
  // hands that money to the winner (or back to its owner). Label them here so spend and rewards exclude them.
  //   stake:  a player's deposit into the duel pool equal to a stake tier (re-arms cost at most 15 G$, and
  //           nothing else a player pays into the pool comes in tier sizes)
  //   win:    a payout equal to the winner's share of a tier, to a wallet with an unmatched stake of that tier
  //   refund: a payout equal to the tier itself (draw, cancel, lost accept race), matched the same way
  // Payouts above the pool's per-call cap arrive as several back-to-back chunks; they are summed per wallet.
  const duelKind = new Map() // `${tx}|${logIndex}` -> { kind, tier }
  if (project.duels) {
    const d = project.duels
    const pool = project.contracts[d.pool].toLowerCase()
    const winOf = (t) => Math.floor((2 * t * (10_000 - d.houseCutBps)) / 10_000)
    const chunkCap = d.maxPayoutChunk ?? 10_000
    const maxGap = (d.maxDaysStakeToPayout ?? 30) * DAY
    const fid = (f) => `${f.tx_hash}|${f.log_index}`
    const stakes = new Map() // `${wallet}|${tier}` -> unmatched stake timestamps, oldest first
    const pending = new Map() // wallet -> { flows, g, ts } chunks of a large payout still adding up
    const openStake = (w, tier, ts) => (stakes.get(`${w}|${tier}`) ?? []).find((t) => t <= ts && ts - t <= maxGap)
    const ordered = flows.filter((f) => f.contract === pool && isPlayerish(f.wallet)).sort((x, y) => x.ts - y.ts || x.log_index - y.log_index)
    for (const f of ordered) {
      const g = gd(f.amount)
      if (f.direction === 'in') {
        if (!d.stakeTiers.includes(g)) continue
        const k = `${f.wallet}|${g}`
        if (!stakes.has(k)) stakes.set(k, [])
        stakes.get(k).push(f.ts)
        duelKind.set(fid(f), { kind: 'duelStake', tier: g })
        continue
      }
      let p = pending.get(f.wallet)
      if (p && f.ts - p.ts > 3600) { pending.delete(f.wallet); p = undefined } // chunks go out within minutes
      const parts = [...(p?.flows ?? []), f]
      const sum = (p?.g ?? 0) + g
      let matched = false
      for (const tier of d.stakeTiers) {
        const kind = sum === winOf(tier) ? 'duelWin' : sum === tier ? 'duelRefund' : null
        if (!kind) continue
        const t0 = openStake(f.wallet, tier, f.ts)
        if (t0 === undefined) continue
        const list = stakes.get(`${f.wallet}|${tier}`)
        list.splice(list.indexOf(t0), 1)
        parts.forEach((x, i) => duelKind.set(fid(x), { kind, tier, last: i === parts.length - 1 }))
        pending.delete(f.wallet)
        matched = true
        break
      }
      // A full-size chunk to a wallet holding a stake too big to settle in one payout may be the start of one.
      if (!matched && g === chunkCap && d.stakeTiers.some((t) => winOf(t) > sum && openStake(f.wallet, t, f.ts) !== undefined)) {
        pending.set(f.wallet, { flows: parts, g: sum, ts: p?.ts ?? f.ts })
      }
    }
  }

  // ---- prizes: season and referral-campaign payouts, told apart from gameplay rewards
  // Each prize chunk is a BountyDistributed whose ref is keccak("<format>") over the program id, the winner's
  // lowercase wallet and the chunk index. Chunks are sent in order, so a winner's refs are checked from 0 until
  // one is missing. The prize label then attaches to the G$ transfer in the same tx.
  const prizeOf = new Map() // tx -> program
  const programs = []
  if (project.prizePrograms) {
    const fmts = project.prizePrograms.refFormats
    const bounties = events.filter((e) => e.event === 'BountyDistributed')
    const byRef = new Map(bounties.map((e) => [e.args.ref.toLowerCase(), e]))
    const winners = [...new Set(bounties.map((e) => e.args.player.toLowerCase()))]
    const rows = db.prepare('SELECT kind, id, name, starts_at, ends_at FROM programs WHERE project = ? ORDER BY starts_at').all(key)
    for (const pg of rows) {
      const fmt = fmts[pg.kind]
      if (!fmt) continue
      let g = 0, paidTo = 0, first = null, last = null
      for (const w of winners) {
        let hit = false
        for (let i = 0; ; i++) {
          const ref = keccak256(toBytes(fmt.replace('{id}', pg.id).replace('{wallet}', w).replace('{i}', String(i))))
          const e = byRef.get(ref)
          if (!e) break
          hit = true
          prizeOf.set(e.tx, pg.name)
          g += gd(e.args.amount)
          first = first === null ? e.ts : Math.min(first, e.ts)
          last = last === null ? e.ts : Math.max(last, e.ts)
        }
        if (hit) paidTo++
      }
      programs.push({ kind: pg.kind, name: pg.name, startsAt: pg.starts_at, endsAt: pg.ends_at, paidG: g, winners: paidTo,
        firstPaid: first && dayKey(first), lastPaid: last && dayKey(last) })
    }
  }

  // ---- money, excluding team wallets
  const poolAddrs = new Set((project.pools ?? []).map((n) => project.contracts[n].toLowerCase()))
  const money = [] // {ts, kind, g, revenue?, w}
  for (const f of flows) {
    if (excluded.has(f.wallet)) continue
    const g = gd(f.amount)
    const duel = duelKind.get(`${f.tx_hash}|${f.log_index}`)
    if (duel) {
      // The house cut is booked once per win, on the last chunk of the prize.
      const cut = duel.kind === 'duelWin' && duel.last ? 2 * duel.tier - Math.floor((2 * duel.tier * (10_000 - project.duels.houseCutBps)) / 10_000) : undefined
      money.push({ ts: f.ts, kind: duel.kind, g, revenue: cut, w: f.wallet })
      continue
    }
    if (f.direction === 'out' && poolAddrs.has(f.contract) && prizeOf.has(f.tx_hash)) {
      money.push({ ts: f.ts, kind: 'prize', g, w: f.wallet, program: prizeOf.get(f.tx_hash) })
      continue
    }
    money.push({ ts: f.ts, kind: f.direction === 'in' ? 'in' : (poolAddrs.has(f.contract) ? 'reward' : 'mktOut'), g, w: f.wallet })
  }
  for (const e of events) {
    if (e.contract !== 'ValorMarketplace') continue
    if (e.event === 'ItemPurchased' && isPlayerish(e.args.buyer.toLowerCase())) money.push({ ts: e.ts, kind: 'mktSpend', g: gd(e.args.price), revenue: gd(e.args.price) })
    if (e.event === 'ResalePurchased' && isPlayerish(e.args.buyer.toLowerCase())) money.push({ ts: e.ts, kind: 'mktSpend', g: gd(e.args.price), revenue: gd(e.args.fee) })
  }
  const withdrawn = events.filter((e) => e.event === 'RevenueWithdrawn').reduce((s, e) => s + gd(e.args.amount), 0)

  // ---- withdrawal fee
  // G$ a player's withdrawal sends to a revenue wallet (the treasury). Only transfers the relay sent count:
  // that is the app charging the fee. Anyone sending G$ to the treasury by hand is not revenue.
  const relays = new Set((project.relays ?? []).map((a) => a.toLowerCase()))
  const revKinds = new Map(Object.entries(project.revenueWallets ?? {}).map(([a, w]) => [a.toLowerCase(), w.kind]))
  const feeRows = revKinds.size ? db.prepare(`
    SELECT r.revenue_wallet, r.from_wallet, r.tx_sender, r.amount, b.ts
    FROM revenue_flows r JOIN blocks b ON b.block = r.block WHERE r.project = ?`).all(key) : []
  for (const r of feeRows) {
    if (!relays.has(r.tx_sender) || !isPlayerish(r.from_wallet)) continue
    money.push({ ts: r.ts, kind: revKinds.get(r.revenue_wallet), g: gd(r.amount), revenue: gd(r.amount), w: r.from_wallet })
  }

  // ---- helpers over a [from, to) window
  const inWin = (ts, a, b) => ts >= a && ts < b
  const sumKind = (kind, a, b, f = 'g') => money.filter((m) => m.kind === kind && inWin(m.ts, a, b)).reduce((s, m) => s + (m[f] ?? 0), 0)
  const REVENUE_KINDS = new Set(['mktSpend', 'withdrawFee', 'duelWin'])
  const revenue = (a, b) => money.filter((m) => REVENUE_KINDS.has(m.kind) && inWin(m.ts, a, b)).reduce((s, m) => s + (m.revenue ?? 0), 0)
  // Every G$ that crossed a Valor contract, duel escrow included (stakes in, prizes and refunds out).
  const MOVED_KINDS = new Set(['in', 'reward', 'prize', 'mktOut', 'duelStake', 'duelWin', 'duelRefund'])
  // Rewards = everything Valor pays players from its pools: gameplay rewards plus season and campaign prizes.
  const rewards = (a, b) => sumKind('reward', a, b) + sumKind('prize', a, b)
  const moved = (a, b) => money.filter((m) => MOVED_KINDS.has(m.kind) && inWin(m.ts, a, b)).reduce((s, m) => s + m.g, 0)
  const countKind = (kind, a, b, pred = () => true) => money.filter((m) => m.kind === kind && inWin(m.ts, a, b) && pred(m)).length
  const activePlayers = (a, b) => new Set(act.filter((x) => players.has(x.w) && inWin(x.ts, a, b)).map((x) => x.w))
  const activeAll = (a, b) => new Set(act.filter((x) => inWin(x.ts, a, b)).map((x) => x.w))
  const txCount = (a, b) => [...txTs.values()].filter((t) => inWin(t, a, b)).length
  const earnersIn = (a, b) => new Set(money.filter((m) => (m.kind === 'reward' || m.kind === 'prize') && inWin(m.ts, a, b)).map((m) => m.w))

  // Runs started, by mode, from AttemptStarted (the only game-record event that names its mode). Endless and
  // Seasonal runs are recorded since 2026-11-23, Gauntlet runs since 2026-08-29. Only players count.
  const RUN_MODES = ['endless', 'seasonal', 'gauntlet']
  // AttemptStarted also marks duel entries (modes duel_create / duel_join, the player's own record of
  // opening or joining a duel). Those still count toward activity, but they are not runs.
  const runEvents = events.filter((e) => e.event === 'AttemptStarted' && RUN_MODES.includes(e.args.mode) && isPlayerish(e.args.player.toLowerCase()))
  const runsIn = (a, b) => {
    const out = Object.fromEntries(RUN_MODES.map((m) => [m, 0]))
    for (const e of runEvents) if (inWin(e.ts, a, b)) out[e.args.mode] = (out[e.args.mode] ?? 0) + 1
    return out
  }
  const runCount = (a, b) => runEvents.filter((e) => inWin(e.ts, a, b)).length

  const FAR = 1e12
  const totals = {
    txs: txTs.size,
    txsLast7d: txCount(now - 7 * DAY, FAR), txsLast30d: txCount(now - 30 * DAY, FAR),
    charactersClaimed: claimTs.size,
    spikeClaimsExcluded: spikeClaims,
    verifiedNow: verifiedPlayers.size,
    verifiedOnChainEvent: [...claimTs.keys()].filter((w) => verTs.has(w)).length,
    verifiedLiveOnly: [...claimTs.keys()].filter((w) => !verTs.has(w) && ver.get(w)?.is_verified === 1).length,
    players: players.size,
    wau: activePlayers(now - 7 * DAY, FAR).size,
    mau: activePlayers(now - 30 * DAY, FAR).size,
    activeAnyWalletMau: activeAll(now - 30 * DAY, FAR).size,
    battles: events.filter((e) => e.event === 'BattleRecorded').length,
    runs: runCount(0, FAR),
    runsByMode: runsIn(0, FAR),
    gMoved: moved(0, FAR),
    gSpentInApp: sumKind('in', 0, FAR),
    gSpentMarketplace: sumKind('mktSpend', 0, FAR),
    marketplacePurchases: money.filter((m) => m.kind === 'mktSpend').length,
    revenue: revenue(0, FAR),
    marketplaceRevenue: sumKind('mktSpend', 0, FAR, 'revenue'),
    marketplaceRevenueWithdrawn: withdrawn,
    withdrawFeeRevenue: sumKind('withdrawFee', 0, FAR, 'revenue'),
    withdrawalsCharged: money.filter((m) => m.kind === 'withdrawFee').length,
    duelCutRevenue: sumKind('duelWin', 0, FAR, 'revenue'),
    duelStaked: sumKind('duelStake', 0, FAR),
    duelStakes: countKind('duelStake', 0, FAR),
    duelPaidToWinners: sumKind('duelWin', 0, FAR),
    duelWins: countKind('duelWin', 0, FAR, (m) => m.revenue !== undefined),
    duelRefunded: sumKind('duelRefund', 0, FAR),
    // Stakes with no settlement yet: open challenges nobody accepted, and accepted duels never resolved.
    // A win settles both stakes (prize + cut = the pair), a refund settles one, so this is exactly what is left.
    duelUnsettled: sumKind('duelStake', 0, FAR) - sumKind('duelWin', 0, FAR) - sumKind('duelWin', 0, FAR, 'revenue') - sumKind('duelRefund', 0, FAR),
    rewardsPaid: rewards(0, FAR),
    rewardsGameplay: sumKind('reward', 0, FAR),
    prizesPaid: sumKind('prize', 0, FAR),
    earners: earnersIn(0, FAR).size,
    itemsRegistered: events.filter((e) => e.event === 'ItemRegistered').length,
    verifiedCheckedAt: verifiedAt ? new Date(verifiedAt * 1000).toISOString() : null,
    walletsVerifyChecked: [...claimTs.keys()].filter((w) => ver.has(w)).length,
  }

  // ---- daily series from project start
  const days = []
  for (let t = startTs; t <= now; t += DAY) {
    const a = t, b = t + DAY
    days.push({
      date: dayKey(a),
      txs: txCount(a, b),
      newPlayers: [...players].filter((w) => inWin(playerSince(w), a, b)).length,
      activePlayers: activePlayers(a, b).size,
      gMoved: moved(a, b),
      gSpent: sumKind('in', a, b),
      marketplaceSpend: sumKind('mktSpend', a, b),
      revenue: revenue(a, b),
      staked: sumKind('duelStake', a, b),
      rewards: rewards(a, b),
      prizes: sumKind('prize', a, b),
      runs: runCount(a, b),
    })
  }

  // ---- weekly: active, new, WoW retention among players
  const byWeek = new Map()
  for (const x of act) {
    if (!players.has(x.w)) continue
    const wk = weekKey(x.ts)
    if (!byWeek.has(wk)) byWeek.set(wk, new Set())
    byWeek.get(wk).add(x.w)
  }
  const nowWk = weekKey(now)
  const weeks = [...byWeek.keys()].sort((a, b) => a - b)
  const weekly = weeks.map((wk) => {
    const cur = byWeek.get(wk), next = byWeek.get(wk + 1)
    // Only a week whose FOLLOWING week is over has a final "retained next week". Counting a week as soon as
    // the current one began (the old `wk < nowWk`) reported the latest figure while its next week was still
    // under way, so it kept climbing and overstated "last full week".
    const done = wk + 1 < nowWk
    return {
      weekStart: weekStart(wk), active: cur.size,
      newPlayers: [...players].filter((w) => weekKey(playerSince(w)) === wk).length,
      retainedNextWeek: done ? [...cur].filter((w) => next?.has(w)).length : null,
    }
  })
  const lastDone = [...weekly].reverse().find((w) => w.retainedNextWeek !== null && w.active > 0)
  const latestRetentionPct = lastDone ? Math.round((1000 * lastDone.retainedNextWeek) / lastDone.active) / 10 : null

  // ---- retention: who came back. Same players and same "active" as everything above, so the
  // headline matches latestRetentionPct (the season target). Weeks run Monday to Sunday, UTC.
  const pc = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null)
  const wkStart = (wk) => wk * 7 * DAY - 3 * DAY
  const activeBetween = (a, b) => new Set(act.filter((x) => players.has(x.w) && x.ts >= a && x.ts < b).map((x) => x.w))
  const both = (A, B) => [...A].filter((w) => B.has(w)).length
  const retention = (() => {
    const cs = wkStart(nowWk), ps = wkStart(nowWk - 1), pps = wkStart(nowWk - 2)
    const elapsed = now - cs
    const base = byWeek.get(nowWk - 1) ?? new Set() // last week's active players
    const base2 = byWeek.get(nowWk - 2) ?? new Set() // the week before it
    // How many of a base group were active by the end of each day of a week (null = day not reached yet).
    const curve = (B, start) => Array.from({ length: 7 }, (_, d) => (start + d * DAY > now ? null : both(B, activeBetween(start, Math.min(start + (d + 1) * DAY, now + 1)))))
    const back = both(base, activeBetween(cs, now + 1))
    const backSamePointLast = both(base2, activeBetween(ps, ps + elapsed))
    const backFinalLast = both(base2, byWeek.get(nowWk - 1) ?? new Set())
    // New players of last week: are they back this week yet?
    const lastNew = new Set([...players].filter((w) => weekKey(playerSince(w)) === nowWk - 1))
    const lastNewBack = both(lastNew, activeBetween(cs, now + 1))
    return {
      weekStart: weekStart(nowWk), daysElapsed: Math.round((elapsed / DAY) * 10) / 10,
      activeSoFar: activeBetween(cs, now + 1).size,
      base: base.size, back, pct: pc(back, base.size),
      lastWeek: {
        weekStart: weekStart(nowWk - 1), base: base2.size,
        backSamePoint: backSamePointLast, pctSamePoint: pc(backSamePointLast, base2.size),
        backFinal: backFinalLast, pctFinal: pc(backFinalLast, base2.size),
      },
      curve: { thisWeek: curve(base, cs), lastWeek: curve(base2, ps) },
      newLastWeek: { size: lastNew.size, back: lastNewBack, pct: pc(lastNewBack, lastNew.size) },
      // Cohort grid: players grouped by the week they joined; each cell is the share active k weeks later.
      cohorts: (() => {
        const rows = []
        for (let wk = Math.max(nowWk - 9, Math.min(...weeks)); wk <= nowWk; wk++) {
          const set = new Set([...players].filter((w) => weekKey(playerSince(w)) === wk))
          if (!set.size) continue
          const cells = []
          for (let k = 1; wk + k <= nowWk; k++) {
            const n = both(set, byWeek.get(wk + k) ?? new Set())
            cells.push({ k, n, pct: pc(n, set.size), partial: wk + k === nowWk })
          }
          rows.push({ weekStart: weekStart(wk), size: set.size, cells })
        }
        return rows
      })(),
      // Day 1 and the first week, for players who joined in the last 90 days and whose window is over.
      early: (() => {
        const dayOf = (ts) => Math.floor(ts / DAY)
        const days = new Map()
        for (const x of act) {
          if (!players.has(x.w)) continue
          if (!days.has(x.w)) days.set(x.w, new Set())
          days.get(x.w).add(dayOf(x.ts))
        }
        let d1n = 0, d1b = 0, w1n = 0, w1b = 0
        for (const [w, c] of claimTs) {
          if (!players.has(w) || c < now - 90 * DAY) continue
          const cd = dayOf(c), ds = days.get(w) ?? new Set()
          if (dayOf(now) >= cd + 2) { d1n++; if (ds.has(cd + 1)) d1b++ }
          if (dayOf(now) >= cd + 8) { w1n++; if ([1, 2, 3, 4, 5, 6, 7].some((i) => ds.has(cd + i))) w1b++ }
        }
        return { day1: { cohort: d1n, back: d1b, pct: pc(d1b, d1n) }, week1: { cohort: w1n, back: w1b, pct: pc(w1b, w1n) } }
      })(),
    }
  })()

  // ---- As GoodData counts it: by transaction SENDER, since the season window opens.
  // GoodData (the GoodBuilders source of truth) counts a wallet only when it sends a transaction to
  // one of the project's addresses; the relay counts as a wallet too. These mirror its definitions,
  // with a players-only figure beside each (relay, team wallets and contracts left out).
  let gooddata = null
  if (project.season) {
    const S = tsOf(project.season.start)
    let sent = []
    try {
      sent = db.prepare(
        'SELECT s.tx_hash AS tx, s.sender AS w, b.ts FROM tx_senders s JOIN blocks b ON b.block = s.block WHERE s.project = ? AND b.ts >= ?',
      ).all(key, S)
    } catch { /* older index without tx_senders */ }
    // Only transactions a Valor contract itself took part in (it emitted an event): GoodData counts
    // transactions to or from the project's addresses, so a plain G$ token transfer that merely
    // credits a pool (the team topping it up, an old relay transferFrom) is not one of them.
    const projectTx = new Set(events.map((e) => e.tx))
    sent = sent.filter((r) => projectTx.has(r.tx))
    const first = new Map()
    const weeksOf = new Map()
    for (const r of sent) {
      if (!first.has(r.w) || r.ts < first.get(r.w)) first.set(r.w, r.ts)
      if (!weeksOf.has(r.w)) weeksOf.set(r.w, new Set())
      weeksOf.get(r.w).add(weekKey(r.ts))
    }
    const senders = [...first.keys()]
    const players = senders.filter(isPlayerish)
    // Onboarded: first transaction within 24h after GoodDollar verification (Valor's on-chain
    // VerificationRecorded is the closest timestamp we have to the face scan itself).
    const onboarded = (ws) => ws.filter((w) => { const v = verTs.get(w); const f = first.get(w); return v != null && f >= v && f - v <= DAY }).length
    // Week-1 retention, pooled: wallets whose first transaction fell in a complete week from the
    // week of 2026-11-16, and the share that sent another the following week.
    const nowWk = weekKey(now)
    const fromWk = weekKey(tsOf('2026-11-16'))
    const retention = (ws) => {
      let cohort = 0, back = 0
      for (const w of ws) {
        const fw = weekKey(first.get(w))
        if (fw < fromWk || fw + 1 >= nowWk) continue // the following week must be over
        cohort++
        if (weeksOf.get(w).has(fw + 1)) back++
      }
      return { cohort, back, pct: cohort ? Math.round((1000 * back) / cohort) / 10 : null }
    }
    const weeklyGd = []
    for (let wk = weekKey(S); wk <= nowWk; wk++) {
      const inWk = sent.filter((r) => weekKey(r.ts) === wk)
      const ws = new Set(inWk.map((r) => r.w))
      weeklyGd.push({
        weekStart: weekStart(wk),
        wallets: ws.size,
        players: [...ws].filter(isPlayerish).length,
        newPlayers: players.filter((w) => weekKey(first.get(w)) === wk).length,
        txsByPlayers: inWk.filter((r) => isPlayerish(r.w)).length,
        txsByRelay: inWk.filter((r) => relays.has(r.w)).length,
      })
    }
    const ret = retention(senders)
    const retPlayers = retention(players)
    gooddata = {
      since: project.season.start,
      txs: sent.length,
      txsWithSender: sent.length,
      txsByPlayers: sent.filter((r) => isPlayerish(r.w)).length,
      txsByRelay: sent.filter((r) => relays.has(r.w)).length,
      activeWallets: senders.length,
      activePlayers: players.length,
      verifiedActive: senders.filter((w) => ver.get(w)?.is_verified === 1).length,
      verifiedActivePlayers: players.filter((w) => ver.get(w)?.is_verified === 1).length,
      onboarded: onboarded(senders),
      onboardedPlayers: onboarded(players),
      retentionWeek1Pct: ret.pct, retentionCohort: ret.cohort, retentionBack: ret.back,
      retentionWeek1PctPlayers: retPlayers.pct,
      weekly: weeklyGd,
    }
  }

  // ---- Groups (off-chain, from the Valor API via the indexer)
  let groups = null, groupsFetchedAt = null
  try {
    const g = db.prepare('SELECT body, fetched_at FROM groups_snapshot WHERE project = ?').get(key)
    if (g) { groups = JSON.parse(g.body); groupsFetchedAt = new Date(g.fetched_at * 1000).toISOString() }
  } catch { /* table missing on an old index: groups stay unknown */ }

  // ---- Season
  let season = null
  if (project.season) {
    const s = project.season
    const sStart = tsOf(s.start)
    const sEnd = tsOf(s.epochEnds[s.epochEnds.length - 1]) + DAY
    const upto = Math.min(now + 1, sEnd)
    const started = now >= sStart
    const flow = started ? {
      txs: txCount(sStart, upto), gMoved: moved(sStart, upto), gSpent: sumKind('in', sStart, upto),
      revenue: revenue(sStart, upto), rewards: rewards(sStart, upto), staked: sumKind('duelStake', sStart, upto),
      earners: earnersIn(sStart, upto).size,
    } : { txs: 0, gMoved: 0, gSpent: 0, revenue: 0, rewards: 0, staked: 0, earners: 0 }
    const stock = {
      verifiedPlayers: totals.players, monthlyActive: totals.mau, weeklyActive: totals.wau,
      weeklyRetentionPct: latestRetentionPct,
    }
    const baseline = {
      verifiedPlayers: [...players].filter((w) => playerSince(w) < sStart).length,
      monthlyActive: activePlayers(sStart - 30 * DAY, sStart).size,
      weeklyActive: activePlayers(sStart - 7 * DAY, sStart).size,
    }
    // Off-chain targets: groups with at least one member, from the last Valor API snapshot.
    const offchain = { groups: groups ? groups.filter((g) => g.members > 0).length : null }
    const targets = Object.entries(s.targets).map(([id, t]) => {
      const actual = t.kind === 'offchain' ? (offchain[id] ?? null) : (stock[id] ?? flow[id] ?? null)
      return {
        id, label: t.label, kind: t.kind, target: t.value, actual,
        baseline: baseline[id] ?? (t.kind === 'flow' ? 0 : null),
        pct: actual === null ? null : Math.round((1000 * actual) / t.value) / 10,
      }
    })
    // The season is counted from `start` (GoodData's Season 5 window opens on 1 November), while the
    // two-week epochs follow the program schedule from `kickoff`. The days in between are a pre-kickoff period.
    const window_ = (a, b) => ({
      status: now >= b ? 'done' : now >= a ? 'live' : 'upcoming',
      txs: txCount(a, b), gMoved: moved(a, b), gSpent: sumKind('in', a, b), revenue: revenue(a, b), staked: sumKind('duelStake', a, b),
      rewards: rewards(a, b), newPlayers: [...players].filter((w) => inWin(playerSince(w), a, b)).length,
      activePlayers: activePlayers(a, b).size,
    })
    const kickoff = s.kickoff ? tsOf(s.kickoff) : sStart
    const preKickoff = kickoff > sStart
      ? { epoch: 0, label: 'Pre-kickoff', start: dayKey(sStart), end: dayKey(kickoff - DAY), ...window_(sStart, kickoff) }
      : null
    let prev = kickoff
    const epochs = s.epochEnds.map((end, i) => {
      const a = prev, b = tsOf(end) + DAY
      prev = b
      return { epoch: i + 1, start: dayKey(a), end, ...window_(a, b) }
    })
    // Season-to-date counters, counting only from the season start. Zero (and no daily series) until it starts.
    const win = [sStart, upto]
    const counters = started ? {
      txs: flow.txs, gMoved: flow.gMoved, gSpent: flow.gSpent, revenue: flow.revenue, rewards: flow.rewards, earners: flow.earners,
      newPlayers: [...players].filter((w) => inWin(playerSince(w), ...win)).length,
      activePlayers: activePlayers(...win).size,
      marketplaceSpend: sumKind('mktSpend', ...win),
      revenueBreakdown: {
        marketplace: sumKind('mktSpend', ...win, 'revenue'),
        withdrawFee: sumKind('withdrawFee', ...win, 'revenue'),
        duelCut: sumKind('duelWin', ...win, 'revenue'),
      },
      staked: sumKind('duelStake', ...win),
      prizes: sumKind('prize', ...win),
      duelStakes: countKind('duelStake', ...win),
      duelPaidToWinners: sumKind('duelWin', ...win),
      duelRefunded: sumKind('duelRefund', ...win),
      purchases: money.filter((x) => x.kind === 'mktSpend' && inWin(x.ts, ...win)).length,
      battles: events.filter((e) => e.event === 'BattleRecorded' && inWin(e.ts, ...win)).length,
      runs: runCount(...win),
      runsByMode: runsIn(...win),
    } : { txs: 0, gMoved: 0, gSpent: 0, revenue: 0, rewards: 0, earners: 0, newPlayers: 0, activePlayers: 0, marketplaceSpend: 0, revenueBreakdown: { marketplace: 0, withdrawFee: 0, duelCut: 0 }, staked: 0, prizes: 0, duelStakes: 0, duelPaidToWinners: 0, duelRefunded: 0, purchases: 0, battles: 0, runs: 0, runsByMode: Object.fromEntries(RUN_MODES.map((m) => [m, 0])) }
    const sDays = []
    if (started) for (let t = sStart; t < upto; t += DAY) {
      const a = t, b = t + DAY
      sDays.push({ date: dayKey(a), txs: txCount(a, b), newPlayers: [...players].filter((w) => inWin(playerSince(w), a, b)).length,
        activePlayers: activePlayers(a, b).size, gMoved: moved(a, b), gSpent: sumKind('in', a, b), revenue: revenue(a, b), staked: sumKind('duelStake', a, b), rewards: rewards(a, b) })
    }
    // Prizes paid in the run-up to the season (a program that ended and paid out days before it started).
    // They count in all-time totals; listing them here keeps them visible on the season view without
    // counting them toward season targets.
    const lead = (s.preSeasonDays ?? 30) * DAY
    const preSeasonPrizes = programs.filter((pg) => pg.paidG > 0 && pg.lastPaid && tsOf(pg.lastPaid) >= sStart - lead && tsOf(pg.lastPaid) < sStart)
    season = { preSeasonPrizes, name: s.name, start: s.start, kickoff: s.kickoff ?? s.start, preKickoff, end: s.epochEnds[s.epochEnds.length - 1], started, counters, days: sDays, targets, epochs }
  }

  return {
    project: key, name: project.name, asOf: new Date(now * 1000).toISOString(), startDate: project.startDate,
    definitions: {
      player: 'A wallet that created a character (CharacterClaimed on ValorGameRecord) and is currently GoodDollar-whitelisted.',
      active: 'A player who played, bought, earned or sent/received G$ in the window, counted from contract events. Relay and team wallets excluded.',
      gMoved: 'G$ into plus out of Valor contracts, team wallets excluded. Includes duel stakes going in and duel prizes and refunds coming out.',
      gSpentInApp: 'G$ players paid into Valor contracts for something (marketplace, re-arms, pools). Duel stakes are not spending and are counted separately.',
      rewards: 'G$ Valor paid players from its reward pools: gameplay rewards plus season and campaign prizes. Duel prizes and refunds are players\' own stakes changing hands, so they are counted separately.',
      prizes: 'Season and referral-campaign payouts, recognised by their on-chain reference (derived from the program id). Prizes paid before a season starts count in all-time totals and are listed on the season, but not toward its targets.',
      staked: 'G$ players put up as duel stakes (Face-Off and wave race share one escrow, so they are counted together).',
      duelUnsettled: 'Stakes not yet paid out or refunded: open challenges and accepted duels that never resolved. Prize plus cut equals both stakes, so this is what remains.',
      battles: 'Every BattleRecorded: campaign fights, duels, each Endless or Seasonal wave cleared and each death, and each finished Gauntlet run.',
      runs: 'Runs started, by mode (AttemptStarted). Endless and Seasonal runs are recorded from 2026-11-23, Gauntlet runs from 2026-08-29. Each run\'s waves also count as battles.',
      revenue: 'G$ Valor keeps: marketplace sales and resale fees, plus the withdrawal fee (relay-sent transfers into the treasury), plus the duel house cut (stake pair minus the winner\'s prize).',
      withdrawFee: 'The cut of each in-app withdrawal, sent by the relay to the treasury wallet. G$ sent to the treasury by hand is not counted.',
      duelCut: 'A reward-pool payout counts as a duel win when it equals the winner\'s share of a stake tier and the winner staked that tier in the previous 30 days. The cut stays in the pool.',
      gooddata: 'Counted the way GoodData (the GoodBuilders source of truth) counts: from the wallet that SENDS each transaction to a Valor contract, since the season window opens. Active wallets include the relay, as GoodData does; the players figure leaves out the relay, team wallets and contracts. Verified = GoodDollar-whitelisted now. Onboarded = first transaction within 24 hours after the wallet\'s on-chain VerificationRecorded. Week-1 retention pools every complete week from 16 November.',
      retention: 'Of the players active last week (Monday to Sunday, UTC), the share active again this week so far. A week is not over until Sunday ends, so the live figure only climbs; last week is shown at the same point of its own week for a fair comparison. Active is the same as everywhere else: played, bought, earned or moved G$. The cohort grid groups players by the week they joined and shows how many were active 1, 2, 3 weeks later. Day 1 is the share active on the day after they joined; first week is the share active at any point in the 7 days after.',
      offchain: 'Groups are not in these contracts. They come from the Valor database through its public API: a group counts once it has at least one member.',
    },
    excludedWallets: [...excluded].map(([wallet, label]) => ({ wallet, label })),
    gooddata, groups, groupsFetchedAt, totals, prizePrograms: programs, days, weekly, latestRetentionPct, retention, season,
  }
}

const fmt = (n) => (n === null || n === undefined ? 'n/a' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 0 }))

export function printMetrics(m) {
  const p = (k, v) => console.log(`${k.padEnd(38)} ${v}`)
  const t = m.totals
  console.log(`\n${m.name.toUpperCase()} on-chain analytics (as of ${m.asOf})\n`)
  p('On-chain txs (all / 30d / 7d)', `${fmt(t.txs)} / ${fmt(t.txsLast30d)} / ${fmt(t.txsLast7d)}`)
  p('Characters claimed', fmt(t.charactersClaimed))
  p('Players (character claimed, spike out)', fmt(t.players))
  p('  verified now (live/recorded)', `${fmt(t.verifiedNow)}  (lower bound: whitelists lapse)`)
  p('Players active MAU / WAU', `${fmt(t.mau)} / ${fmt(t.wau)}`)
  p('Battles recorded', fmt(t.battles))
  p('Runs started (endless / seasonal / gauntlet)', `${fmt(t.runs)} (${fmt(t.runsByMode.endless)} / ${fmt(t.runsByMode.seasonal)} / ${fmt(t.runsByMode.gauntlet)})`)
  p('G$ moved (team wallets excluded)', fmt(t.gMoved))
  p('G$ spent in app', fmt(t.gSpentInApp))
  p('  of which marketplace', `${fmt(t.gSpentMarketplace)} (${fmt(t.marketplacePurchases)} purchases)`)
  p('Revenue to Valor', fmt(t.revenue))
  p('  marketplace / withdrawn from it', `${fmt(t.marketplaceRevenue)} / ${fmt(t.marketplaceRevenueWithdrawn)}`)
  p('  withdrawal fees', `${fmt(t.withdrawFeeRevenue)} (${fmt(t.withdrawalsCharged)} withdrawals)`)
  p('  duel house cut', `${fmt(t.duelCutRevenue)} (${fmt(t.duelWins)} duel wins)`)
  p('Rewards paid / earners', `${fmt(t.rewardsPaid)} / ${fmt(t.earners)}`)
  p('  gameplay / prizes', `${fmt(t.rewardsGameplay)} / ${fmt(t.prizesPaid)}`)
  for (const pg of m.prizePrograms ?? []) p(`    ${pg.name}`, `${fmt(pg.paidG)} to ${fmt(pg.winners)} winners${pg.lastPaid ? ', paid ' + pg.lastPaid : ''}`)
  p('Duel stakes', `${fmt(t.duelStaked)} (${fmt(t.duelStakes)} stakes)`)
  p('  to winners / refunded', `${fmt(t.duelPaidToWinners)} (${fmt(t.duelWins)} wins) / ${fmt(t.duelRefunded)}`)
  p('  still held in the pool', fmt(t.duelUnsettled))
  console.log('\nExcluded wallets:')
  m.excludedWallets.forEach((x) => console.log(`  ${x.wallet}  ${x.label}`))
  if (m.season) {
    console.log(`\n${m.season.name} (${m.season.start} to ${m.season.end})${m.season.started ? '' : '  [not started]'}`)
    for (const x of m.season.targets) console.log(`  ${x.label.padEnd(40)} ${fmt(x.actual).padStart(10)} / ${fmt(x.target).padStart(10)}  ${x.pct === null ? '' : x.pct + '%'}`)
  }
  console.log()
}
