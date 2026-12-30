'use strict';
const db = require('../db');

const DB = 'shopping';
let schemaReady = null;

function ensureGenerationTreeSchema() {
  if (!schemaReady) {
    schemaReady = db.query(
      DB,
      `CREATE TABLE IF NOT EXISTS dbo.commerza_generation_tree (
         regno BIGINT PRIMARY KEY,
         loginid VARCHAR(40) NOT NULL DEFAULT '',
         name VARCHAR(150) NOT NULL DEFAULT '',
         sponsor_regno BIGINT,
         gen_parent_regno BIGINT,
         gen_slot INT NOT NULL DEFAULT 1,
         side SMALLINT NOT NULL DEFAULT 1,
         active BOOLEAN NOT NULL DEFAULT true,
         created_at TIMESTAMP NOT NULL DEFAULT NOW()
       );
       CREATE INDEX IF NOT EXISTS ix_cgt_parent ON dbo.commerza_generation_tree (gen_parent_regno, gen_slot, regno);`
    ).catch((e) => {
      if (e && (e.code === '42501' || /must be owner/i.test(e.message))) return;
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

function fmtLogin(m) {
  return String(m.loginid || m.username || (m.regno ? `CG${m.regno}` : '')).trim();
}

function fmtName(m) {
  return [m.fname, m.lname].filter(Boolean).join(' ').trim() || fmtLogin(m);
}

async function resolveSponsorRegno(m) {
  let sp = Number(m.introregno || 0);
  if (!sp && m.sponserid) {
    const row = await db.queryOne(
      'affiliate',
      `SELECT regno FROM member_master
       WHERE lower(COALESCE(loginid, '')) = lower(@id)
          OR lower(COALESCE(username, '')) = lower(@id)
       ORDER BY regno LIMIT 1`,
      { id: String(m.sponserid).trim() }
    );
    sp = Number(row?.regno || 0);
  }
  if (sp === Number(m.regno)) return 0;
  return sp;
}

/**
 * 10-wide balanced BFS spillover:
 * - Each parent holds up to 10 direct generation children (slots 1..10).
 * - If sponsor has < 10 children, place directly under sponsor.
 * - If sponsor is full (10/10), scan sponsor's subtree level-by-level (BFS) and pick
 *   the node with the FEWEST children first (tie-broken left-to-right by slot/regno).
 */
async function findGenerationPlacement(sponsorRegno) {
  if (!sponsorRegno) return { genParentRegno: null, genSlot: 1 };

  let levelNodes = [Number(sponsorRegno)];
  const visited = new Set([Number(sponsorRegno)]);

  while (levelNodes.length > 0) {
    const children = await db.query(
      DB,
      `SELECT regno, gen_parent_regno, gen_slot
       FROM dbo.commerza_generation_tree
       WHERE gen_parent_regno = ANY(@parents::bigint[])
       ORDER BY gen_slot ASC, regno ASC`,
      { parents: levelNodes }
    );

    const byParent = new Map();
    for (const p of levelNodes) byParent.set(Number(p), []);
    for (const c of children) {
      const pid = Number(c.gen_parent_regno);
      if (byParent.has(pid)) byParent.get(pid).push(c);
    }

    let bestParent = null;
    let bestCount = 10;
    for (const p of levelNodes) {
      const list = byParent.get(Number(p)) || [];
      if (list.length < bestCount) {
        bestCount = list.length;
        bestParent = Number(p);
      }
    }

    if (bestParent !== null && bestCount < 10) {
      const usedSlots = new Set((byParent.get(bestParent) || []).map((c) => Number(c.gen_slot)));
      let slot = 1;
      while (usedSlots.has(slot) && slot <= 10) slot += 1;
      return { genParentRegno: bestParent, genSlot: slot };
    }

    const nextLevel = [];
    for (const p of levelNodes) {
      for (const c of byParent.get(Number(p)) || []) {
        const cid = Number(c.regno);
        if (!visited.has(cid)) {
          visited.add(cid);
          nextLevel.push(cid);
        }
      }
    }
    levelNodes = nextLevel;
  }

  return { genParentRegno: Number(sponsorRegno), genSlot: 1 };
}

/** Ensures a member (and their sponsor chain) is placed in dbo.commerza_generation_tree. */
async function placeMemberInGenerationTree(regno, _seen = new Set()) {
  await ensureGenerationTreeSchema();
  const r = Number(regno || 0);
  if (!r || _seen.has(r)) return null;
  _seen.add(r);

  const existing = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_generation_tree WHERE regno = @r', { r });
  if (existing) return existing;

  const m = await db.queryOne(
    'affiliate',
    'SELECT regno, loginid, username, fname, lname, introregno, sponserid, side, status FROM member_master WHERE regno = @r LIMIT 1',
    { r }
  );
  if (!m) return null;

  const sponsorRegno = await resolveSponsorRegno(m);
  if (sponsorRegno > 0) {
    await placeMemberInGenerationTree(sponsorRegno, _seen);
  }

  return db.tx(DB, async (t) => {
    await t.exec("SELECT pg_advisory_xact_lock(hashtext('commerza_generation_tree_place'))");
    const again = await t.queryOne('SELECT * FROM dbo.commerza_generation_tree WHERE regno = @r', { r });
    if (again) return again;

    const { genParentRegno, genSlot } = await findGenerationPlacement(sponsorRegno);
    return t.queryOne(
      `INSERT INTO dbo.commerza_generation_tree
         (regno, loginid, name, sponsor_regno, gen_parent_regno, gen_slot, side, active)
       VALUES (@regno, @loginid, @name, @sponsor, @parent, @slot, @side, @active)
       ON CONFLICT (regno) DO NOTHING
       RETURNING *`,
      {
        regno: r,
        loginid: fmtLogin(m),
        name: fmtName(m),
        sponsor: sponsorRegno || null,
        parent: genParentRegno,
        slot: genSlot,
        side: Number(m.side || 1) === 2 ? 2 : 1,
        active: m.status !== false,
      }
    );
  });
}

let lastBackfillAt = 0;
async function syncMissingMembers(force = false) {
  await ensureGenerationTreeSchema();
  const now = Date.now();
  if (!force && now - lastBackfillAt < 15000) return;
  lastBackfillAt = now;

  const existingRows = await db.query(DB, 'SELECT regno FROM dbo.commerza_generation_tree');
  const existingSet = new Set(existingRows.map((x) => Number(x.regno)));
  const allMembers = await db.query(
    'affiliate',
    'SELECT regno FROM member_master ORDER BY regno ASC'
  );
  for (const m of allMembers) {
    const r = Number(m.regno);
    if (!existingSet.has(r)) {
      await placeMemberInGenerationTree(r);
      existingSet.add(r);
    }
  }
}

/**
 * Walks up the 10-wide Generation Tree (up to `maxLevels` recipients).
 * When `eligibleOnly` is true, checks the entire tree upward and skips free/inactive
 * members without consuming a level slot. When `includeSelf` is true, Level 1 is
 * `buyerRegno` (if eligible; otherwise skipped).
 */
async function getGenerationUplineParents(
  buyerRegno,
  maxLevels = 10,
  { includeSelf = false, eligibleOnly = false } = {}
) {
  await syncMissingMembers(false);
  await placeMemberInGenerationTree(buyerRegno);

  const { hasActivePaidPackage } = eligibleOnly ? require('./memberAccount') : { hasActivePaidPackage: null };
  const isEligible = async (regno) => {
    if (!eligibleOnly) return true;
    const mm = await db.queryOne('affiliate', 'SELECT status FROM member_master WHERE regno = @r LIMIT 1', { r: regno });
    if (!mm || mm.status === false) return false;
    const pkg = await hasActivePaidPackage(regno).catch(() => ({ eligible: false }));
    return Boolean(pkg.eligible);
  };

  const parents = [];
  const visited = new Set();
  let current = Number(buyerRegno);
  if (!current) return parents;

  if (includeSelf) {
    visited.add(current);
    if (await isEligible(current)) {
      parents.push({ level: 1, regno: current, isSelf: true });
    }
  } else {
    visited.add(current);
  }

  while (parents.length < maxLevels && current) {
    const node = await db.queryOne(
      DB,
      'SELECT gen_parent_regno FROM dbo.commerza_generation_tree WHERE regno = @r LIMIT 1',
      { r: current }
    );
    let parentRegno = Number(node?.gen_parent_regno || 0);
    if (!parentRegno) {
      const mm = await db.queryOne(
        'affiliate',
        `SELECT COALESCE(NULLIF(mm.introregno, 0), sp.regno, 0) AS parent_regno
         FROM member_master mm
         LEFT JOIN member_master sp ON COALESCE(mm.introregno, 0) = 0 AND COALESCE(mm.sponserid, '') <> ''
                                   AND lower(sp.loginid) = lower(mm.sponserid)
         WHERE mm.regno = @r LIMIT 1`,
        { r: current }
      );
      parentRegno = Number(mm?.parent_regno || 0);
    }
    if (!parentRegno || visited.has(parentRegno)) break;
    visited.add(parentRegno);
    if (await isEligible(parentRegno)) {
      parents.push({ level: parents.length + 1, regno: parentRegno, isSelf: false });
    }
    current = parentRegno;
  }

  return parents;
}

/**
 * Returns flat list of root + up to `maxDepth` levels of descendants (compatible with LevelTree
 * and nested org-chart rendering via `genParentRegno` + `genSlot` + `level`).
 */
async function getGenerationTreeView(rootRegno, maxDepth = 2) {
  await syncMissingMembers(false);
  const rootId = Number(rootRegno || 0);
  if (!rootId) return [];
  await placeMemberInGenerationTree(rootId);

  const root = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_generation_tree WHERE regno = @r', { r: rootId });
  if (!root) return [];

  const allNodes = [{ ...root, level: 0 }];
  let frontier = [rootId];
  const seen = new Set([rootId]);

  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth += 1) {
    const children = await db.query(
      DB,
      `SELECT * FROM dbo.commerza_generation_tree
       WHERE gen_parent_regno = ANY(@parents::bigint[])
       ORDER BY gen_parent_regno ASC, gen_slot ASC, regno ASC`,
      { parents: frontier }
    );
    const nextFrontier = [];
    for (const c of children) {
      const cid = Number(c.regno);
      if (!seen.has(cid)) {
        seen.add(cid);
        allNodes.push({ ...c, level: depth });
        nextFrontier.push(cid);
      }
    }
    frontier = nextFrontier;
  }

  // Attach child counts and sponsor loginid for display
  const regnos = allNodes.map((n) => Number(n.regno));
  const counts = await db.query(
    DB,
    `SELECT gen_parent_regno AS parent, COUNT(*)::int AS cnt
     FROM dbo.commerza_generation_tree
     WHERE gen_parent_regno = ANY(@ids::bigint[])
     GROUP BY gen_parent_regno`,
    { ids: regnos }
  );
  const countMap = new Map(counts.map((c) => [Number(c.parent), Number(c.cnt)]));

  const sponsorIds = Array.from(new Set(allNodes.map((n) => Number(n.sponsor_regno || 0)).filter((x) => x > 0)));
  const sponsorLoginMap = new Map();
  if (sponsorIds.length > 0) {
    const spRows = await db.query(
      DB,
      'SELECT regno, loginid FROM dbo.commerza_generation_tree WHERE regno = ANY(@ids::bigint[])',
      { ids: sponsorIds }
    );
    for (const s of spRows) sponsorLoginMap.set(Number(s.regno), s.loginid);
  }

  const { hasActivePaidPackage } = require('./memberAccount');
  const [pkgEntries, cpRows, mpRows] = await Promise.all([
    Promise.all(
      regnos.map(async (r) => {
        const check = await hasActivePaidPackage(r).catch(() => ({ eligible: false, isCompany: false }));
        return [r, check];
      })
    ),
    db.query(
      'affiliate',
      'SELECT regno, COALESCE(amount, 0)::numeric AS cp FROM dbo.cppoint WHERE regno = ANY(@ids::bigint[])',
      { ids: regnos }
    ).catch(() => []),
    db.query(
      'affiliate',
      `SELECT regno,
              COALESCE(availablecommissionwallet, 0)::numeric AS wallet,
              COALESCE(totalincome, 0)::numeric AS total_income
       FROM dbo.member_performance
       WHERE regno = ANY(@ids::bigint[])`,
      { ids: regnos }
    ).catch(() => []),
  ]);
  const pkgMap = new Map(pkgEntries);
  const cpMap = new Map(cpRows.map((r) => [Number(r.regno), Number(r.cp || 0)]));
  const mpMap = new Map(mpRows.map((r) => [Number(r.regno), { wallet: Number(r.wallet || 0), totalIncome: Number(r.total_income || 0) }]));

  return allNodes.map((n) => {
    const r = Number(n.regno);
    const pkg = pkgMap.get(r) || { eligible: false, isCompany: false };
    const cashbackPoints = cpMap.get(r) || 0;
    const mp = mpMap.get(r) || { wallet: 0, totalIncome: 0 };
    const hasCashbackPoints = cashbackPoints > 0 || mp.wallet > 0 || mp.totalIncome > 0;
    return {
      regno: r,
      loginid: n.loginid,
      username: n.loginid,
      name: n.name,
      active: n.active ? 1 : 0,
      hasPaidPackage: Boolean(pkg.eligible),
      hasPackage: Boolean(pkg.eligible),
      isFreeUser: !pkg.eligible,
      isCompany: Boolean(pkg.isCompany),
      accountType: pkg.eligible ? 'paid' : 'free',
      cashbackPoints,
      incomeWallet: mp.wallet,
      totalIncome: mp.totalIncome,
      hasCashbackPoints,
      genParentRegno: n.gen_parent_regno ? Number(n.gen_parent_regno) : 0,
      genSlot: Number(n.gen_slot || 1),
      sponsorRegno: n.sponsor_regno ? Number(n.sponsor_regno) : 0,
      sponsorLoginId: sponsorLoginMap.get(Number(n.sponsor_regno || 0)) || '',
      side: Number(n.side || 1),
      level: n.level,
      childCount: countMap.get(r) || 0,
    };
  });
}

async function searchGenerationTree(queryText) {
  await syncMissingMembers(false);
  const q = String(queryText || '').trim();
  if (!q) return [];
  const hit = await db.queryOne(
    DB,
    `SELECT regno FROM dbo.commerza_generation_tree
     WHERE lower(loginid) = lower(@q) OR lower(name) LIKE lower(@like) OR regno::text = @q
     ORDER BY (lower(loginid) = lower(@q)) DESC, regno ASC LIMIT 1`,
    { q, like: `%${q}%` }
  );
  if (!hit) return [];
  return getGenerationTreeView(Number(hit.regno), 2);
}

module.exports = {
  ensureGenerationTreeSchema,
  placeMemberInGenerationTree,
  syncMissingMembers,
  getGenerationUplineParents,
  getGenerationTreeView,
  searchGenerationTree,
};
