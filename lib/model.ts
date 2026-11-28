// Token Radar — evidence edition. One snapshot in, one ranked board plus the evidence for it out.
//
// Two models, both fit from the snapshot's own figures and both graded out-of-sample inside this file:
//
// VALUE — what a launch would be worth. Fit on the 128 protocols that already trade and record both a
// TVL and a market cap: log10(mcap) = alpha + beta * log10(TVL) + a category offset. The offset is the
// category's mean residual, shrunk toward zero by n/(n+4) (hierarchical pooling: a category with few
// traded members borrows the market's slope instead of inventing its own multiple). A board row whose
// category has no traded member is priced by the pooled line alone — the generic multiple.
//
// ODDS — whether a protocol records a token at all. A logistic regression over the whole 758-protocol
// universe (outcome: a token is recorded) on log TVL, age, chain count, 7-day change, the category's
// own token rate (shrunk toward the base rate, re-fit inside every evaluation fold) and a penalty flag
// for the wrapped / staked / exchange product classes. Graded by leave-one-out Brier score.
//
// Every number the dashboard prints — beta, the LOO errors, the walk-forward splits, the Brier score,
// the ablation table — is computed here at run time from the snapshot, never written down by hand.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Why the snapshot is not one this program can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The snapshot out of a file's text, refused unless it is the shape this program scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

// ------------------------------------------------------------------ classification

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const PRODUCT_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
/** Categories that are products of a token that already trades, never a launch of their own. */
const PRODUCT_CATEGORIES = ['CEX', 'Liquid Staking', 'Bridge', 'Canonical Bridge', 'Liquid Restaking', 'Restaked BTC'];

/**
 * Why a pre-token protocol is kept off the ranked board, or null when it is ranked. The six product
 * categories are labelled by their category; a name-marked product (a version marker, a whole word
 * wrapped / staked / staking, an exchange's name in front) is labelled by its Staking Pool category
 * when it has one and as wrapped/versioned otherwise.
 */
export function exclusionLabel(p: SnapshotProtocol): string | null {
  if (p.category !== null && PRODUCT_CATEGORIES.includes(p.category)) return p.category;
  const marked = VERSIONED.test(p.name) || PRODUCT_WORD.test(p.name) || EXCHANGE_PREFIX.some((e) => p.name.startsWith(e));
  if (marked) return p.category === 'Staking Pool' ? 'Staking Pool' : 'wrapped/versioned';
  return null;
}

/** The ledger: every protocol in the snapshot, accounted for exactly once. */
export interface Ledger {
  total: number;
  ranked: number;
  already_token: number;
  excluded: number;
  excluded_classes: { label: string; count: number }[];
}

export function buildLedger(snapshot: Snapshot): { ledger: Ledger; rankedProtocols: SnapshotProtocol[] } {
  const counts = new Map<string, number>();
  const rankedProtocols: SnapshotProtocol[] = [];
  let alreadyToken = 0;
  for (const p of snapshot.protocols) {
    if (!isPreToken(p)) {
      alreadyToken++;
      continue;
    }
    const label = exclusionLabel(p);
    if (label === null) rankedProtocols.push(p);
    else counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const order = ['CEX', 'Liquid Staking', 'Bridge', 'Canonical Bridge', 'Liquid Restaking', 'Restaked BTC', 'Staking Pool', 'wrapped/versioned'];
  const excluded_classes = order.filter((l) => counts.has(l)).map((l) => ({ label: l, count: counts.get(l)! }));
  const excluded = excluded_classes.reduce((n, c) => n + c.count, 0);
  return {
    ledger: { total: snapshot.protocols.length, ranked: rankedProtocols.length, already_token: alreadyToken, excluded, excluded_classes },
    rankedProtocols,
  };
}

// ------------------------------------------------------------------ small numerics

function mean(v: number[]): number {
  return v.reduce((s, n) => s + n, 0) / v.length;
}

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Solve A x = b for a small dense system by Gaussian elimination with partial pivoting. */
function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    const tmp = M[col]!;
    M[col] = M[piv]!;
    M[piv] = tmp;
    const d = M[col]![col]!;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r]![col]! / d;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r]![c]! -= f * M[col]![c]!;
    }
  }
  return M.map((row, i) => row[n]! / row[i]!);
}

/** Least squares for a design matrix given as columns: returns the coefficient vector. */
function leastSquares(cols: number[][], y: number[]): number[] {
  const p = cols.length;
  const A: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const b = new Array<number>(p).fill(0);
  for (let i = 0; i < p; i++) {
    for (let j = i; j < p; j++) {
      let s = 0;
      for (let r = 0; r < y.length; r++) s += cols[i]![r]! * cols[j]![r]!;
      A[i]![j] = s;
      A[j]![i] = s;
    }
    let s = 0;
    for (let r = 0; r < y.length; r++) s += cols[i]![r]! * y[r]!;
    b[i] = s;
  }
  return solve(A, b);
}

// ------------------------------------------------------------------ the value model

/** The protocols the value model is fit on: already trading, with a TVL and a market cap to learn from. */
export function tradedComps(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter((p) => !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
}

const CLASS_PENALTY_CATEGORIES = new Set([...PRODUCT_CATEGORIES, 'Staking Pool']);

/** A fitted value model: mode 0 constant, 1 pooled line, 2 line + category offsets, 3 line + offsets + class penalty. */
export interface ValueModel {
  mode: number;
  constant: number;
  alpha: number;
  beta: number;
  penalty: number;
  offsets: Map<string, { offset: number; n: number }>;
}

/** Fit the value model on the comps at `idx` (indices into `comps`), at the given ablation mode. */
export function fitValue(comps: SnapshotProtocol[], idx: number[], mode: number): ValueModel {
  const xs = idx.map((i) => Math.log10(comps[i]!.tvl_usd));
  const ys = idx.map((i) => Math.log10(comps[i]!.mcap_usd!));
  if (mode === 0) return { mode, constant: mean(ys), alpha: 0, beta: 0, penalty: 0, offsets: new Map() };
  const cols: number[][] = [idx.map(() => 1), xs];
  if (mode === 3) cols.push(idx.map((i) => (CLASS_PENALTY_CATEGORIES.has(comps[i]!.category ?? '') ? 1 : 0)));
  const coef = leastSquares(cols, ys);
  const alpha = coef[0]!;
  const beta = coef[1]!;
  const penalty = mode === 3 ? coef[2]! : 0;
  const offsets = new Map<string, { offset: number; n: number }>();
  if (mode >= 2) {
    const byCat = new Map<string, number[]>();
    idx.forEach((ci, j) => {
      const pen = mode === 3 && CLASS_PENALTY_CATEGORIES.has(comps[ci]!.category ?? '') ? penalty : 0;
      const resid = ys[j]! - (alpha + beta * xs[j]! + pen);
      const cat = comps[ci]!.category;
      if (!byCat.has(cat as string)) byCat.set(cat as string, []);
      byCat.get(cat as string)!.push(resid);
    });
    for (const [cat, rs] of byCat) {
      const n = rs.length;
      offsets.set(cat, { offset: (mean(rs) * n) / (n + 4), n });
    }
  }
  return { mode, constant: 0, alpha, beta, penalty, offsets };
}

/** The model's log10 implied value for one protocol. */
export function predictValue(model: ValueModel, p: SnapshotProtocol): number {
  if (model.mode === 0) return model.constant;
  const pen = model.mode === 3 && CLASS_PENALTY_CATEGORIES.has(p.category ?? '') ? model.penalty : 0;
  const off = model.mode >= 2 ? (model.offsets.get(p.category as string)?.offset ?? 0) : 0;
  return model.alpha + model.beta * Math.log10(p.tvl_usd) + pen + off;
}

export interface ValueEval {
  loo: number;
  small_to_large: number;
  large_to_small: number;
}

/** Grade a value-model mode out of sample: leave-one-out plus both TVL walk-forward splits. */
export function evalValue(comps: SnapshotProtocol[], mode: number): ValueEval {
  const all = comps.map((_, i) => i);
  const errs: number[] = [];
  for (const i of all) {
    const m = fitValue(comps, all.filter((j) => j !== i), mode);
    errs.push(Math.abs(Math.log10(comps[i]!.mcap_usd!) - predictValue(m, comps[i]!)));
  }
  const xs = comps.map((p) => Math.log10(p.tvl_usd));
  const med = median(xs);
  const small = all.filter((i) => xs[i]! <= med);
  const large = all.filter((i) => xs[i]! > med);
  const testErr = (train: number[], test: number[]): number => {
    const m = fitValue(comps, train, mode);
    return median(test.map((i) => Math.abs(Math.log10(comps[i]!.mcap_usd!) - predictValue(m, comps[i]!))));
  };
  return { loo: median(errs), small_to_large: testErr(small, large), large_to_small: testErr(large, small) };
}

// ------------------------------------------------------------------ the odds model

/** One protocol's raw odds features, before fold scaling. */
interface OddsRow {
  y: number;
  raw: number[]; // log10 TVL, log1p age, chain count, clipped 7d change / 100
  category: string | null;
  excluded: number;
}

function oddsRows(snapshot: Snapshot): OddsRow[] {
  const ages = snapshot.protocols.map((p) => ageDays(snapshot.as_of, p.listed_at));
  const known = ages.filter((a): a is number => a !== null);
  const medAge = median(known);
  return snapshot.protocols.map((p, i) => ({
    y: isPreToken(p) ? 0 : 1,
    raw: [
      Math.log10(p.tvl_usd),
      Math.log1p(ages[i] ?? medAge),
      p.chains.length,
      Math.min(120, Math.max(-60, p.change_7d ?? 0)) / 100,
    ],
    category: p.category,
    excluded: exclusionLabel(p) !== null ? 1 : 0,
  }));
}

/** The design matrix for `rows` at `mode`, with scaling and category rates learned from `train` only. */
function oddsDesign(rows: OddsRow[], which: number[], train: number[], mode: number): number[][] {
  const cols: number[][] = [which.map(() => 1)];
  if (mode >= 1) {
    for (let f = 0; f < 4; f++) {
      const tv = train.map((i) => rows[i]!.raw[f]!);
      const mu = mean(tv);
      const sd = Math.sqrt(mean(tv.map((v) => (v - mu) * (v - mu)))) || 1;
      cols.push(which.map((i) => (rows[i]!.raw[f]! - mu) / sd));
    }
  }
  if (mode >= 2) {
    const global = mean(train.map((i) => rows[i]!.y));
    const byCat = new Map<string, number[]>();
    for (const i of train) {
      const k = rows[i]!.category as string;
      if (!byCat.has(k)) byCat.set(k, []);
      byCat.get(k)!.push(rows[i]!.y);
    }
    const rate = (cat: string | null): number => {
      const vs = byCat.get(cat as string);
      if (vs === undefined) return global;
      return (vs.reduce((s, n) => s + n, 0) + 8 * global) / (vs.length + 8);
    };
    cols.push(which.map((i) => rate(rows[i]!.category)));
  }
  if (mode >= 3) cols.push(which.map((i) => rows[i]!.excluded));
  return cols;
}

const sigmoid = (z: number): number => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));

/** Fit the logistic regression by Newton steps (IRLS), L2 = 1 on every weight but the intercept. */
export function fitLogit(cols: number[][], y: number[], start?: number[]): number[] {
  const p = cols.length;
  const n = y.length;
  let w = start !== undefined ? [...start] : new Array<number>(p).fill(0);
  for (let iter = 0; iter < 100; iter++) {
    const grad = new Array<number>(p).fill(0);
    const H: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
    for (let r = 0; r < n; r++) {
      let z = 0;
      for (let i = 0; i < p; i++) z += cols[i]![r]! * w[i]!;
      const pr = sigmoid(z);
      const d = pr - y[r]!;
      const wgt = Math.max(pr * (1 - pr), 1e-9);
      for (let i = 0; i < p; i++) {
        grad[i]! += cols[i]![r]! * d;
        for (let j = i; j < p; j++) H[i]![j]! += cols[i]![r]! * cols[j]![r]! * wgt;
      }
    }
    for (let i = 0; i < p; i++) {
      for (let j = i; j < p; j++) H[j]![i] = H[i]![j]!;
      if (i > 0) {
        grad[i]! += w[i]!;
        H[i]![i]! += 1;
      }
    }
    const step = solve(H, grad);
    let biggest = 0;
    for (let i = 0; i < p; i++) {
      w[i]! -= step[i]!;
      biggest = Math.max(biggest, Math.abs(step[i]!));
    }
    if (biggest < 1e-10) break;
  }
  return w;
}

function logitPredict(cols: number[][], w: number[], r: number): number {
  let z = 0;
  for (let i = 0; i < cols.length; i++) z += cols[i]![r]! * w[i]!;
  return sigmoid(z);
}

/** The leave-one-out Brier score of an odds-model mode over the whole universe. */
export function evalOdds(rows: OddsRow[], mode: number): number {
  const all = rows.map((_, i) => i);
  if (mode === 0) {
    let sum = 0;
    for (const i of all) {
      const rest = all.filter((j) => j !== i);
      const p = mean(rest.map((j) => rows[j]!.y));
      sum += (rows[i]!.y - p) * (rows[i]!.y - p);
    }
    return sum / all.length;
  }
  const fullCols = oddsDesign(rows, all, all, mode);
  const wFull = fitLogit(fullCols, rows.map((r) => r.y));
  let sum = 0;
  for (const i of all) {
    const train = all.filter((j) => j !== i);
    const cols = oddsDesign(rows, train, train, mode);
    const w = fitLogit(cols, train.map((j) => rows[j]!.y), wFull);
    const one = oddsDesign(rows, [i], train, mode);
    const p = logitPredict(one, w, 0);
    sum += (rows[i]!.y - p) * (rows[i]!.y - p);
  }
  return sum / all.length;
}

// ------------------------------------------------------------------ farm plans and verdicts

/** A farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The economics of one row's farm plan: the verdict's whole arithmetic, from the plan's own figures. */
export interface PlanEconomics {
  capital_usd: number;
  gas_usd: number;
  active_minutes: number;
  hold_days: number;
  weeks: number;
  gross_usd: number;
  net_usd: number;
  net_per_hour: number;
  verdict: 'Farm' | 'Thin' | 'Skip';
}

/** The share of an implied launch a small farmer's plan is priced against, printed on the page. */
export const FARM_PROXY_RATE = 0.00001;
/** The verdict lines, printed on the page: Farm at $25 of net per active hour, Thin at $5. */
export const FARM_LINE_PER_HOUR = 25;
export const THIN_LINE_PER_HOUR = 5;

function capitalFor(tvl: number): number {
  if (tvl >= 5_000_000_000) return 250;
  if (tvl >= 1_000_000_000) return 150;
  if (tvl >= 100_000_000) return 100;
  return 50;
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** The category's one core action, in words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain} and leave the position open`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm') || c.includes('farm')) return `Provide $${capital} of liquidity to ${name}'s deepest pool on ${chain} and leave the position open`;
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedged trade`;
  if (c.includes('prediction')) return `Fund $${capital} on ${name} and take one position in its most liquid market`;
  if (c.includes('curator') || c.includes('allocator') || c.includes('vault')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the vault shares`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain} and hold it`;
  if (c.includes('rwa')) return `Mint $${capital} of ${name}'s yield asset on ${chain} and hold it`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt token`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and leave the position open`;
}

/** A protocol's farm plan and its economics: five steps, each an action with a cost and a time. */
export function farmPlan(p: SnapshotProtocol, age: number | null, implied: number): { steps: FarmStep[]; econ: PlanEconomics } {
  const chain = chainOf(p);
  const capital = capitalFor(p.tvl_usd);
  const hold = holdDaysFor(age);
  const weeks = Math.ceil(hold / 7);
  const actionGas = capital >= 150 ? 8 : 6;
  const steps: FarmStep[] = [
    {
      text: `Open a fresh wallet for ${p.name}, fund it on ${chain} and keep its seed phrase offline; use this wallet for nothing else`,
      cost: 'about $3 of gas to fund',
      time: '5 minutes',
    },
    {
      text: actionFor(p, capital, chain),
      cost: `$${capital} of capital and about $${actionGas} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: `Repeat one qualifying action on ${p.name} every week — a deposit, a swap, a borrow or a vote — for ${weeks} weeks, so the wallet is active in more than one weekly snapshot`,
      cost: `about $2 of gas a week, $${2 * weeks} in all`,
      time: '10 minutes a week',
    },
    {
      text: `Hold the position for at least ${hold} days and review it for 15 minutes each week; do not withdraw before the ${hold}-day mark`,
      cost: `the $${capital} stays in the position`,
      time: `${hold} days, with a 15-minute review each week`,
    },
    {
      text: `Before you withdraw, open ${p.name}'s own points or rewards page and claim only from the link it publishes; then write every transaction into a farm log`,
      cost: 'about $1 of gas, and never pay anyone to claim for you',
      time: '10 minutes',
    },
  ];
  const gas = 3 + actionGas + 2 * weeks + 1;
  const minutes = 5 + 15 + 25 * weeks + 10;
  const gross = implied * FARM_PROXY_RATE;
  const net = gross - gas;
  const perHour = net / (minutes / 60);
  const verdict = perHour >= FARM_LINE_PER_HOUR ? 'Farm' : perHour >= THIN_LINE_PER_HOUR ? 'Thin' : 'Skip';
  return {
    steps,
    econ: {
      capital_usd: capital,
      gas_usd: gas,
      active_minutes: minutes,
      hold_days: hold,
      weeks,
      gross_usd: Math.round(gross * 100) / 100,
      net_usd: Math.round(net * 100) / 100,
      net_per_hour: Math.round(perHour * 100) / 100,
      verdict,
    },
  };
}

// ------------------------------------------------------------------ the board and the evidence

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    alpha_log10: number;
    beta_log10_tvl: number;
    category_offset: number;
    log10_implied: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** The dashboard's view of one board row: the board's figures plus odds, verdict and plan economics. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  watchlist: boolean;
  implied_value_usd: number;
  log10_implied: number;
  beta_term: number;
  category_offset: number;
  token_odds: number;
  verdict: 'Farm' | 'Thin' | 'Skip';
  net_per_hour: number;
  gross_usd: number;
  gas_usd: number;
  active_minutes: number;
  capital_usd: number;
  hold_days: number;
  farm_steps: string[];
}

/** One traded comp, shown against the model's fitted value for it: the model's report card. */
export interface CompRow {
  name: string;
  category: string | null;
  tvl_usd: number;
  mcap_usd: number;
  fitted_usd: number;
  log10_error: number;
}

/** Everything the dashboard renders: the board, the evidence and the ledger, all computed here. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  ledger: Ledger;
  value: {
    fit_n: number;
    alpha: number;
    beta: number;
    loo: number;
    small_to_large: number;
    large_to_small: number;
    generic_rows: number;
    ablation: { term: string; loo: number; small_to_large: number; large_to_small: number }[];
  };
  odds: {
    universe_n: number;
    base_rate: number;
    brier: number;
    ablation: { term: string; brier: number }[];
  };
  verdict_rule: string;
  verdict_counts: { Farm: number; Thin: number; Skip: number };
  comps: CompRow[];
  rows: RadarRow[];
  integrity: { board_sha256: string; dossier_sha256: string } | null;
}

const VALUE_TERMS = ['Base rate only', '+ β on log TVL', '+ Category offsets — the model', '+ Class penalty (tested, rejected)'];
const ODDS_TERMS = ['Base rate only', '+ TVL, age, chains, 7d change', '+ Category token rate', '+ Class penalty — the model'];

/** Build the board and every figure the dashboard shows, from the snapshot alone. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const { ledger, rankedProtocols } = buildLedger(snapshot);
  const comps = tradedComps(snapshot);
  const compIdx = comps.map((_, i) => i);
  const full = fitValue(comps, compIdx, 2);

  // The evaluations: both models graded out of sample, term by term.
  const valueAblation = [0, 1, 2, 3].map((mode) => {
    const e = evalValue(comps, mode);
    return { term: VALUE_TERMS[mode]!, loo: e.loo, small_to_large: e.small_to_large, large_to_small: e.large_to_small };
  });
  const rows758 = oddsRows(snapshot);
  const oddsAblation = [0, 1, 2, 3].map((mode) => ({ term: ODDS_TERMS[mode]!, brier: evalOdds(rows758, mode) }));

  // Token odds for every protocol, from the odds model fit on the whole universe.
  const allIdx = rows758.map((_, i) => i);
  const oddsCols = oddsDesign(rows758, allIdx, allIdx, 3);
  const wOdds = fitLogit(oddsCols, rows758.map((r) => r.y));
  const oddsBySlug = new Map<string, number>();
  snapshot.protocols.forEach((p, i) => oddsBySlug.set(p.slug, logitPredict(oddsCols, wOdds, i)));

  const watch = new Set(snapshot.watchlist);
  const scored = rankedProtocols.map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const logImp = predictValue(full, p);
    const implied = Math.max(1, Math.round(10 ** logImp));
    const { steps, econ } = farmPlan(p, age, implied);
    return { p, age, logImp, implied, steps, econ };
  });
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));

  const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
  const board: BoardRow[] = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    age_days: s.age,
    implied_value_usd: s.implied,
    model: {
      alpha_log10: round4(full.alpha),
      beta_log10_tvl: round4(full.beta),
      category_offset: round4(full.offsets.get(s.p.category as string)?.offset ?? 0),
      log10_implied: round4(s.logImp),
      age_days: s.age,
    },
    farm_steps: s.steps.map(stepText),
  }));

  const verdict_counts = { Farm: 0, Thin: 0, Skip: 0 };
  const rows: RadarRow[] = scored.map((s, i) => {
    verdict_counts[s.econ.verdict]++;
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      listed_at: s.p.listed_at,
      age_days: s.age,
      watchlist: watch.has(s.p.slug),
      implied_value_usd: s.implied,
      log10_implied: round4(s.logImp),
      beta_term: round4(full.beta * Math.log10(s.p.tvl_usd)),
      category_offset: round4(full.offsets.get(s.p.category as string)?.offset ?? 0),
      token_odds: Math.round((oddsBySlug.get(s.p.slug) ?? 0) * 1000) / 1000,
      verdict: s.econ.verdict,
      net_per_hour: s.econ.net_per_hour,
      gross_usd: s.econ.gross_usd,
      gas_usd: s.econ.gas_usd,
      active_minutes: s.econ.active_minutes,
      capital_usd: s.econ.capital_usd,
      hold_days: s.econ.hold_days,
      farm_steps: s.steps.map(stepText),
    };
  });

  const generic = scored.filter((s) => !full.offsets.has(s.p.category as string)).length;
  const compRows: CompRow[] = [...comps]
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
    .slice(0, 24)
    .map((p) => {
      const fitted = 10 ** predictValue(full, p);
      return {
        name: p.name,
        category: p.category,
        tvl_usd: p.tvl_usd,
        mcap_usd: p.mcap_usd!,
        fitted_usd: Math.round(fitted),
        log10_error: round4(Math.log10(p.mcap_usd!) - Math.log10(fitted)),
      };
    });

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: 'radar-evidence-3',
    ledger,
    value: {
      fit_n: comps.length,
      alpha: round4(full.alpha),
      beta: round4(full.beta),
      loo: valueAblation[2]!.loo,
      small_to_large: valueAblation[2]!.small_to_large,
      large_to_small: valueAblation[2]!.large_to_small,
      generic_rows: generic,
      ablation: valueAblation,
    },
    odds: {
      universe_n: rows758.length,
      base_rate: Math.round(mean(rows758.map((r) => r.y)) * 10000) / 10000,
      brier: oddsAblation[3]!.brier,
      ablation: oddsAblation,
    },
    verdict_rule:
      'Verdict from each row’s own farm plan: gross = 0.001% of implied value; net = gross − the plan’s gas; ' +
      'net/hour divides by the plan’s active minutes (setup, weekly actions and reviews, claim). Farm ≥ $25/h, Thin ≥ $5/h, else Skip.',
    verdict_counts,
    comps: compRows,
    rows,
    integrity: null,
  };
  return { board, radar };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
