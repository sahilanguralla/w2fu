import type {
  ActualBudgetPayeeRecord,
  SpendCategorizationRuleRecord,
  SpendCategoryRecord,
  SpendCategorySource,
  SpendRuleCondition,
  SpendRuleStage,
  WealthTransactionRecord,
} from '@w2fu/shared';

const MAX_REGEX_LENGTH = 120;
const MCC_4_DIGIT_RE = /^\d{4}$/;

// Detect nested quantifiers / catastrophic backtracking patterns before compiling regexes from Actual rules.
// Rejects constructs like `(a+)+`, `(a*)*`, `(\w+)+`, `(a|aa)+`, `([a-z]+){2,}`, `(.*a){2,}`
const NESTED_QUANTIFIER_RE = /\([^()]*[+*?][^()]*\)\s*(?:[+*?]|\{\s*\d)/;
const QUANTIFIED_ALT_OVERLAP_RE = /\([^()]*\|[^()]*\)\s*(?:[+*]|\{\s*[2-9]|\{\s*\d{2,})/;
const BACKREFERENCE_RE = /\\[1-9]/;
const LOOKAROUND_RE = /\(\?[=!<]/;

export function isSafeRuleRegex(pattern: string): boolean {
  if (typeof pattern !== 'string') return false;
  if (pattern.length === 0 || pattern.length > MAX_REGEX_LENGTH) return false;
  if (NESTED_QUANTIFIER_RE.test(pattern)) return false;
  if (QUANTIFIED_ALT_OVERLAP_RE.test(pattern)) return false;
  if (BACKREFERENCE_RE.test(pattern)) return false;
  if (LOOKAROUND_RE.test(pattern)) return false;
  // Also reject multi-level parenthesized quantifiers e.g. `((a+))+`
  let depth = 0;
  const groupHasQuantifier: boolean[] = [];
  let escaped = false;
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      continue;
    }
    if (inCharClass) continue;

    if (ch === '(') {
      depth += 1;
      if (depth > 4) return false;
      groupHasQuantifier.push(false);
    } else if (ch === ')') {
      if (depth <= 0) return false;
      const hadInnerQuantifier = groupHasQuantifier.pop() ?? false;
      depth -= 1;
      const next = pattern[i + 1] ?? '';
      const groupQuantified = next === '+' || next === '*' || next === '?' || next === '{';
      if (hadInnerQuantifier && groupQuantified) {
        return false;
      }
      if ((hadInnerQuantifier || groupQuantified) && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
    } else if (ch === '+' || ch === '*' || ch === '{') {
      if (groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
    }
  }
  return depth === 0 && !inCharClass;
}

export function compileSafeRuleRegex(pattern: string): RegExp | null {
  if (!isSafeRuleRegex(pattern)) return null;
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

function normalizeMccValue(raw: unknown): string {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 9999) {
    const padded = String(raw).padStart(4, '0');
    return MCC_4_DIGIT_RE.test(padded) ? padded : '';
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (MCC_4_DIGIT_RE.test(trimmed)) return trimmed;
    const digitsMatch = /^(\d{4})\b/.exec(trimmed);
    if (digitsMatch?.[1]) return digitsMatch[1];
  }
  return '';
}

/**
 * Opportunistically extract a 4-digit ISO 18245 Merchant Category Code from SimpleFIN
 * `raw_metadata_json` (`mcc`, `merchant_category_code`, `merchantCategoryCode`,
 * `category_code`, `sic`, or nested `merchant.mcc`).
 */
export function extractMccFromMetadata(meta: Record<string, unknown> | null | undefined): string {
  if (!meta || typeof meta !== 'object') return '';
  const directKeys = [
    'mcc',
    'MCC',
    'merchant_category_code',
    'merchantCategoryCode',
    'category_code',
    'sic',
  ];
  for (const key of directKeys) {
    const found = normalizeMccValue(meta[key]);
    if (found) return found;
  }
  const { merchant } = meta;
  if (merchant && typeof merchant === 'object') {
    const mRec = merchant as Record<string, unknown>;
    for (const key of ['mcc', 'MCC', 'category_code', 'merchant_category_code']) {
      const found = normalizeMccValue(mRec[key]);
      if (found) return found;
    }
  }
  return '';
}

export type CanonicalSpendBucket =
  | 'Groceries'
  | 'Dining & Coffee'
  | 'Housing & Utilities'
  | 'Transit & Gas'
  | 'Travel'
  | 'Shopping'
  | 'Subscriptions & Software'
  | 'Healthcare'
  | 'Entertainment'
  | 'Personal & Services'
  | 'Education'
  | 'Other';

const MCC_EXACT_MAP: Readonly<Record<string, CanonicalSpendBucket>> = {
  // Groceries
  '5411': 'Groceries',
  '5422': 'Groceries',
  '5441': 'Groceries',
  '5451': 'Groceries',
  '5462': 'Groceries',
  '5499': 'Groceries',
  // Dining & Coffee
  '5811': 'Dining & Coffee',
  '5812': 'Dining & Coffee',
  '5813': 'Dining & Coffee',
  '5814': 'Dining & Coffee',
  // Housing & Utilities
  '4814': 'Housing & Utilities',
  '4816': 'Housing & Utilities',
  '4900': 'Housing & Utilities',
  '6513': 'Housing & Utilities',
  // Transit & Gas
  '4111': 'Transit & Gas',
  '4112': 'Transit & Gas',
  '4121': 'Transit & Gas',
  '4131': 'Transit & Gas',
  '4784': 'Transit & Gas',
  '5541': 'Transit & Gas',
  '5542': 'Transit & Gas',
  '5552': 'Transit & Gas',
  '7523': 'Transit & Gas',
  '7538': 'Transit & Gas',
  '7542': 'Transit & Gas',
  // Travel
  '4411': 'Travel',
  '4511': 'Travel',
  '4722': 'Travel',
  '7011': 'Travel',
  '7012': 'Travel',
  '7512': 'Travel',
  // Healthcare
  '5047': 'Healthcare',
  '5122': 'Healthcare',
  '5912': 'Healthcare',
  '5975': 'Healthcare',
  '5976': 'Healthcare',
  '8011': 'Healthcare',
  '8021': 'Healthcare',
  '8031': 'Healthcare',
  '8041': 'Healthcare',
  '8042': 'Healthcare',
  '8043': 'Healthcare',
  '8049': 'Healthcare',
  '8050': 'Healthcare',
  '8062': 'Healthcare',
  '8071': 'Healthcare',
  '8099': 'Healthcare',
  // Subscriptions & Software
  '4899': 'Subscriptions & Software',
  '5734': 'Subscriptions & Software',
  '5815': 'Subscriptions & Software',
  '5816': 'Subscriptions & Software',
  '5817': 'Subscriptions & Software',
  '5818': 'Subscriptions & Software',
  '5968': 'Subscriptions & Software',
  '7372': 'Subscriptions & Software',
  '7379': 'Subscriptions & Software',
  // Shopping
  '5200': 'Shopping',
  '5211': 'Shopping',
  '5251': 'Shopping',
  '5261': 'Shopping',
  '5300': 'Shopping',
  '5309': 'Shopping',
  '5310': 'Shopping',
  '5311': 'Shopping',
  '5331': 'Shopping',
  '5399': 'Shopping',
  '5611': 'Shopping',
  '5621': 'Shopping',
  '5631': 'Shopping',
  '5641': 'Shopping',
  '5651': 'Shopping',
  '5655': 'Shopping',
  '5661': 'Shopping',
  '5691': 'Shopping',
  '5699': 'Shopping',
  '5712': 'Shopping',
  '5719': 'Shopping',
  '5722': 'Shopping',
  '5732': 'Shopping',
  '5941': 'Shopping',
  '5942': 'Shopping',
  '5943': 'Shopping',
  '5944': 'Shopping',
  '5945': 'Shopping',
  '5947': 'Shopping',
  '5948': 'Shopping',
  '5977': 'Shopping',
  '5992': 'Shopping',
  '5995': 'Shopping',
  '5999': 'Shopping',
  // Entertainment
  '7832': 'Entertainment',
  '7841': 'Entertainment',
  '7911': 'Entertainment',
  '7922': 'Entertainment',
  '7929': 'Entertainment',
  '7932': 'Entertainment',
  '7933': 'Entertainment',
  '7941': 'Entertainment',
  '7991': 'Entertainment',
  '7992': 'Entertainment',
  '7994': 'Entertainment',
  '7996': 'Entertainment',
  '7997': 'Entertainment',
  '7998': 'Entertainment',
  '7999': 'Entertainment',
  // Personal & Services
  '7210': 'Personal & Services',
  '7211': 'Personal & Services',
  '7216': 'Personal & Services',
  '7230': 'Personal & Services',
  '7297': 'Personal & Services',
  '7298': 'Personal & Services',
  '7299': 'Personal & Services',
  '0742': 'Personal & Services',
  '8351': 'Personal & Services',
  // Education
  '8211': 'Education',
  '8220': 'Education',
  '8241': 'Education',
  '8244': 'Education',
  '8249': 'Education',
  '8299': 'Education',
};

export function mapMccToCanonicalBucket(mccCode: string): CanonicalSpendBucket | null {
  if (!MCC_4_DIGIT_RE.test(mccCode)) return null;
  const exact = MCC_EXACT_MAP[mccCode];
  if (exact) return exact;
  const num = Number(mccCode);
  // ISO 18245 airline (3000-3350), car rental (3351-3500), hotel/lodging (3501-3999)
  if (num >= 3000 && num <= 3999) return 'Travel';
  if (num >= 8000 && num <= 8099) return 'Healthcare';
  if (num >= 8200 && num <= 8299) return 'Education';
  return null;
}

const KEYWORD_RULES: readonly { bucket: CanonicalSpendBucket; pattern: RegExp }[] = [
  {
    bucket: 'Groceries',
    pattern:
      /\b(trader joe'?s?|whole foods|safeway|kroger|costco\s*(whse|wholesale)?|wegmans|aldi|publix|sprouts|h-e-b|heb|ralphs|vons|albertsons|instacart|freshdirect|erewhon|hmart|h mart|99 ranch|mitsuwa|grocery|supermarket|market basket)\b/i,
  },
  {
    bucket: 'Dining & Coffee',
    pattern:
      /\b(starbucks|blue bottle|peet'?s|philz|dunkin|doordash|uber\s*eats|grubhub|caviar|postmates|chipotle|sweetgreen|shake shack|in-n-out|chick-fil-a|mcdonald'?s|panera|panda express|sushi|ramen|taqueria|pizzeria|bakery|cafe|coffee|bistro|restaurant|grill|bar\s*&\s*grill|tavern|brewpub)\b/i,
  },
  {
    bucket: 'Housing & Utilities',
    pattern:
      /\b(pg&?e|pacific gas|con\s*ed|conedison|sce|socal edison|ladwp|comcast|xfinity|sonic\.net|verizon\s*(fios|wireless)|at&t|t-mobile|water\s*(dept|utility)|recology|waste management|electric\s*(co|utility)|rent\s*payment|hoa\s*(dues|fee)|equity residential|avalonbay|greystar)\b/i,
  },
  {
    bucket: 'Transit & Gas',
    pattern:
      /\b(uber(?!\s*eats)|lyft|waymo|chevron|shell\s*(oil|station)?|exxon|mobil|arco|76\s*station|valero|bp\s*#|costco gas|supercharger|tesla supercharger|electrify america|chargepoint|evgo|bart|mta|caltrain|clipper\s*card|fastrak|ez-?pass|parking|spothero|jiffy lube)\b/i,
  },
  {
    bucket: 'Travel',
    pattern:
      /\b(delta air|united air|american air|southwest air|alaska air|jetblue|air france|lufthansa|british airways|airbnb|vrbo|marriott|hilton|hyatt|four seasons|ihg|westin|sheraton|expedia|booking\.com|kayak|hertz|avis|enterprise rent|national car|amtrak|tsa precheck|global entry)\b/i,
  },
  {
    bucket: 'Subscriptions & Software',
    pattern:
      /\b(netflix|spotify|hulu|disney\+|disney plus|max\.com|hbo|youtube\s*(premium|tv)|apple\.com\/bill|icloud|openai|chatgpt|anthropic|claude\.ai|github|1password|dropbox|notion|figma|adobe|microsoft\s*365|google\s*(one|storage|workspace)|new york times|nytimes|wsj|wall street journal|economist|substack|patreon|amazon prime)\b/i,
  },
  {
    bucket: 'Healthcare',
    pattern:
      /\b(cvs|walgreens|rite aid|pharmacy|kaiser|sutter health|ucsf|stanford health|one medical|zocdoc|quest diagnostics|labcorp|dental|dentist|orthodont|optometr|vision|hospital|clinic|medical|urgent care|therapy|therapist|chiropract)\b/i,
  },
  {
    bucket: 'Entertainment',
    pattern:
      /\b(amc\s*theatr|regal\s*cinema|alamo drafthouse|ticketmaster|stubhub|seatgeek|live nation|eventbrite|museum|aquarium|zoo|bowling|golf\s*club|steamgames|playstation|nintendo|xbox|audible|kindle|movie)\b/i,
  },
  {
    bucket: 'Shopping',
    pattern:
      /\b(amazon|amzn|target|walmart|best buy|apple store|ikea|home depot|lowe'?s|ace hardware|nordstrom|uniqlo|zara|gap|old navy|banana republic|lululemon|nike|rei\b|sephora|ulta|etsy|wayfair|crate\s*&\s*barrel|west elm|williams-sonoma|chewy|petco|petsmart|barnes\s*&\s*noble|bookshop)\b/i,
  },
  {
    bucket: 'Personal & Services',
    pattern:
      /\b(barber|salon|haircut|dry clean|laundry|laundromat|spa|massage|equinox|ymca|24 hour fitness|planet fitness|orangetheory|soulcycle|barry'?s|peloton|daycare|childcare|vet|veterinar|tailor|shoe repair|usps|ups store|fedex office)\b/i,
  },
  {
    bucket: 'Education',
    pattern:
      /\b(tuition|university|college|coursera|udemy|edx|masterclass|duolingo|brilliant\.org|school|academy|textbook)\b/i,
  },
];

const BUCKET_SYNONYMS: Readonly<Record<CanonicalSpendBucket, readonly string[]>> = {
  Groceries: ['groceries', 'grocery', 'supermarket', 'food & groceries', 'groceries & household'],
  'Dining & Coffee': [
    'dining & coffee',
    'dining',
    'restaurants',
    'dining out',
    'food & dining',
    'eating out',
    'coffee',
    'coffee & cafes',
    'takeout',
    'food',
  ],
  'Housing & Utilities': [
    'housing & utilities',
    'utilities',
    'housing',
    'rent',
    'rent & mortgage',
    'internet',
    'phone & internet',
    'bills & utilities',
    'home',
  ],
  'Transit & Gas': [
    'transit & gas',
    'transportation',
    'transport',
    'transit',
    'gas',
    'gas & fuel',
    'auto & transport',
    'commute',
    'rideshare',
  ],
  Travel: ['travel', 'vacation', 'vacations', 'flights & hotels', 'trips'],
  Shopping: ['shopping', 'clothing', 'retail', 'general merchandise', 'household', 'home goods'],
  'Subscriptions & Software': [
    'subscriptions & software',
    'subscriptions',
    'software',
    'streaming',
    'digital services',
    'memberships',
  ],
  Healthcare: ['healthcare', 'health', 'medical', 'health & medical', 'pharmacy', 'doctor'],
  Entertainment: ['entertainment', 'fun', 'fun money', 'recreation', 'movies & events'],
  'Personal & Services': [
    'personal & services',
    'personal care',
    'personal',
    'fitness',
    'gym',
    'services',
    'pets',
  ],
  Education: ['education', 'learning', 'tuition', 'books & education'],
  Other: ['other', 'miscellaneous', 'misc', 'general', 'uncategorized'],
};

export function matchKeywordBucket(
  payee: string,
  description: string,
): CanonicalSpendBucket | null {
  const combined = `${payee || ''} ${description || ''}`.trim();
  if (!combined) return null;
  for (const rule of KEYWORD_RULES) {
    if (rule.pattern.test(combined)) {
      return rule.bucket;
    }
  }
  return null;
}

export interface CategorizationContext {
  categories: readonly SpendCategoryRecord[];
  rules: readonly SpendCategorizationRuleRecord[];
  payees: readonly ActualBudgetPayeeRecord[];
}

export interface CategorizationOutcome {
  categoryId: number | null;
  source: SpendCategorySource;
  normalizedPayee: string;
  mccCode: string;
  skippedLocked: boolean;
}

export interface CompiledCategorizationEngine {
  categorize(tx: WealthTransactionRecord): CategorizationOutcome;
}

function normalizeText(val: unknown): string {
  return String(val ?? '')
    .trim()
    .toLowerCase();
}

function toNumericAmountCents(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Math.trunc(val);
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val.trim());
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return null;
}

interface WorkingTxState {
  importedPayee: string;
  payeeName: string;
  payeeExternalId: string | null;
  notes: string;
  amountCents: number;
  mccCode: string;
  categoryExternalId: string | null;
  matchedCategoryId: number | null;
}

function evaluateStringOp(op: string, candidateRaw: string, targetRaw: unknown): boolean {
  const candidate = normalizeText(candidateRaw);
  const opLower = op.toLowerCase();

  if (opLower === 'oneof' || opLower === 'notoneof') {
    const list = Array.isArray(targetRaw)
      ? targetRaw.map(normalizeText)
      : [normalizeText(targetRaw)];
    const hit = list.some((v) => v.length > 0 && candidate === v);
    return opLower === 'oneof' ? hit : !hit;
  }

  if (opLower === 'matches') {
    if (typeof targetRaw !== 'string') return false;
    const re = compileSafeRuleRegex(targetRaw);
    if (!re) return false;
    return re.test(candidateRaw);
  }

  const target = normalizeText(targetRaw);
  if (!target) return false;

  switch (opLower) {
    case 'is':
      return candidate === target;
    case 'isnot':
      return candidate !== target;
    case 'contains':
      return candidate.includes(target);
    case 'doesnotcontain':
      return !candidate.includes(target);
    case 'starts_with':
    case 'startswith':
      return candidate.startsWith(target);
    default:
      return false;
  }
}

function evaluateAmountOp(op: string, amountCents: number, targetRaw: unknown): boolean {
  const opLower = op.toLowerCase();
  if (opLower === 'isbetween' && targetRaw && typeof targetRaw === 'object') {
    const rec = targetRaw as Record<string, unknown>;
    const num1 = toNumericAmountCents(rec.num1);
    const num2 = toNumericAmountCents(rec.num2);
    if (num1 === null || num2 === null) return false;
    const lo = Math.min(num1, num2);
    const hi = Math.max(num1, num2);
    return amountCents >= lo && amountCents <= hi;
  }

  const target = toNumericAmountCents(targetRaw);
  if (target === null) return false;

  switch (opLower) {
    case 'is':
      return amountCents === target;
    case 'isnot':
      return amountCents !== target;
    case 'gt':
      return amountCents > target;
    case 'gte':
      return amountCents >= target;
    case 'lt':
      return amountCents < target;
    case 'lte':
      return amountCents <= target;
    case 'isapprox': {
      const tolerance = Math.max(100, Math.round(Math.abs(target) * 0.075));
      return Math.abs(amountCents - target) <= tolerance;
    }
    default:
      return false;
  }
}

function evaluateCustomCondition(cond: SpendRuleCondition, state: WorkingTxState): boolean {
  const field = cond.field.toLowerCase();
  switch (field) {
    case 'payee':
      return evaluateStringOp(cond.op, state.payeeName || state.importedPayee, cond.value);
    case 'description':
    case 'notes':
      return evaluateStringOp(cond.op, state.notes, cond.value);
    case 'payee_or_description':
      return (
        evaluateStringOp(cond.op, state.payeeName || state.importedPayee, cond.value) ||
        evaluateStringOp(cond.op, state.notes, cond.value) ||
        evaluateStringOp(
          cond.op,
          `${state.payeeName || state.importedPayee} ${state.notes}`.trim(),
          cond.value,
        )
      );
    case 'mcc':
      return state.mccCode.length > 0 && evaluateStringOp(cond.op, state.mccCode, cond.value);
    case 'amount_cents':
    case 'amount': {
      const compareAmt = field === 'amount_cents' ? Math.abs(state.amountCents) : state.amountCents;
      return evaluateAmountOp(cond.op, compareAmt, cond.value);
    }
    default:
      return false;
  }
}

function evaluateActualCondition(
  cond: SpendRuleCondition,
  state: WorkingTxState,
  payeeNameByExtId: ReadonlyMap<string, string>,
): boolean {
  const field = cond.field.toLowerCase();
  const opLower = cond.op.toLowerCase();

  if (field === 'imported_payee') {
    return (
      evaluateStringOp(cond.op, state.importedPayee, cond.value) ||
      (state.notes.length > 0 &&
        (opLower === 'contains' || opLower === 'matches') &&
        evaluateStringOp(cond.op, state.notes, cond.value))
    );
  }

  if (field === 'payee') {
    if (opLower === 'is' || opLower === 'isnot') {
      const targetStr = String(cond.value ?? '').trim();
      if (!targetStr) return false;
      const targetName = payeeNameByExtId.get(targetStr);
      const matchedById = state.payeeExternalId !== null && state.payeeExternalId === targetStr;
      const matchedByName = targetName
        ? normalizeText(state.payeeName) === normalizeText(targetName) ||
          normalizeText(state.importedPayee) === normalizeText(targetName)
        : normalizeText(state.payeeName) === normalizeText(targetStr);
      const matched = matchedById || matchedByName;
      return opLower === 'is' ? matched : !matched;
    }
    if (opLower === 'oneof' || opLower === 'notoneof') {
      const vals = Array.isArray(cond.value) ? cond.value : [cond.value];
      const matched = vals.some((v) => {
        const s = String(v ?? '').trim();
        if (!s) return false;
        if (state.payeeExternalId !== null && state.payeeExternalId === s) return true;
        const resolved = payeeNameByExtId.get(s);
        if (resolved) {
          return (
            normalizeText(state.payeeName) === normalizeText(resolved) ||
            normalizeText(state.importedPayee) === normalizeText(resolved)
          );
        }
        return normalizeText(state.payeeName) === normalizeText(s);
      });
      return opLower === 'oneof' ? matched : !matched;
    }
    return evaluateStringOp(cond.op, state.payeeName || state.importedPayee, cond.value);
  }

  if (field === 'notes') {
    return evaluateStringOp(cond.op, state.notes, cond.value);
  }

  if (field === 'amount') {
    const opts = cond.options;
    let candidate = state.amountCents;
    if (opts && opts.outflow === true && candidate > 0) return false;
    if (opts && opts.inflow === true && candidate < 0) return false;
    if (opts && (opts.outflow === true || opts.inflow === true)) {
      candidate = Math.abs(candidate);
      const targetNum = toNumericAmountCents(cond.value);
      if (targetNum !== null) {
        return evaluateAmountOp(cond.op, candidate, Math.abs(targetNum));
      }
    }
    return evaluateAmountOp(cond.op, candidate, cond.value);
  }

  // Actual-only internal fields (e.g., Actual account UUIDs not mapped to w2fu) safely do not match.
  return false;
}

function resolveBucketCategoryId(
  bucket: CanonicalSpendBucket,
  actualCategories: readonly SpendCategoryRecord[],
  builtinByLowerName: ReadonlyMap<string, SpendCategoryRecord>,
): number | null {
  if (actualCategories.length > 0) {
    const synonyms = BUCKET_SYNONYMS[bucket] ?? [bucket.toLowerCase()];
    // Exact name match against active Actual categories first
    for (const syn of synonyms) {
      const exact = actualCategories.find((c) => c.name.trim().toLowerCase() === syn);
      if (exact) return exact.id;
    }
    // Substring match against active Actual category names / group names
    for (const syn of synonyms) {
      if (syn.length < 4) continue;
      const partial = actualCategories.find((c) => c.name.trim().toLowerCase().includes(syn));
      if (partial) return partial.id;
    }
  }
  const builtin = builtinByLowerName.get(bucket.toLowerCase());
  return builtin ? builtin.id : null;
}

/**
 * Build a deterministic, stateless categorization engine from current DB categories, rules, and payees.
 *
 * Precedence:
 *  1. Manual locked override (`spend_category_locked === true`)
 *  2. Local `w2fu` custom rules (`source === 'custom'`, `enabled`, ordered by `priority ASC, id ASC`)
 *  3. Actual Budget synced rules (`source === 'actual'`, `enabled`, stages `pre -> main -> post`)
 *  4. SimpleFIN MCC extraction & ISO 18245 lookup
 *  5. Built-in merchant keyword fallback
 *  6. Uncategorized (`null`, `'none'`)
 */
export function buildCategorizationEngine(
  ctx: CategorizationContext,
): CompiledCategorizationEngine {
  const categoryById = new Map<number, SpendCategoryRecord>();
  const actualCategoryByExtId = new Map<string, SpendCategoryRecord>();
  const activeActualCategories: SpendCategoryRecord[] = [];
  const builtinByLowerName = new Map<string, SpendCategoryRecord>();

  for (const cat of ctx.categories) {
    categoryById.set(cat.id, cat);
    if (cat.source === 'actual' && cat.external_id) {
      actualCategoryByExtId.set(cat.external_id, cat);
      if (!cat.is_income && !cat.is_hidden) {
        activeActualCategories.push(cat);
      }
    } else if (cat.source === 'builtin') {
      builtinByLowerName.set(cat.name.trim().toLowerCase(), cat);
    }
  }

  const payeeNameByExtId = new Map<string, string>();
  const payeeExtIdByLowerName = new Map<string, string>();
  for (const p of ctx.payees) {
    if (p.transfer_acct) continue;
    payeeNameByExtId.set(p.external_id, p.name);
    const lower = p.name.trim().toLowerCase();
    if (lower && !payeeExtIdByLowerName.has(lower)) {
      payeeExtIdByLowerName.set(lower, p.external_id);
    }
  }

  const customRules = ctx.rules
    .filter((r) => r.source === 'custom' && r.enabled)
    .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.id - b.id));

  const actualByStage: Record<SpendRuleStage, SpendCategorizationRuleRecord[]> = {
    pre: [],
    main: [],
    post: [],
  };
  for (const r of ctx.rules) {
    if (r.source === 'actual' && r.enabled) {
      actualByStage[r.stage].push(r);
    }
  }
  for (const stage of ['pre', 'main', 'post'] as const) {
    actualByStage[stage].sort((a, b) =>
      a.priority !== b.priority ? a.priority - b.priority : a.id - b.id,
    );
  }

  return {
    categorize(tx: WealthTransactionRecord): CategorizationOutcome {
      const extractedMcc =
        tx.mcc_code && MCC_4_DIGIT_RE.test(tx.mcc_code)
          ? tx.mcc_code
          : extractMccFromMetadata(tx.raw_metadata_json);

      // 1. Preserve manual locked category untouched
      if (tx.spend_category_locked) {
        return {
          categoryId: tx.spend_category_id ?? null,
          source: tx.spend_category_source ?? 'manual',
          normalizedPayee: tx.normalized_payee ?? '',
          mccCode: extractedMcc,
          skippedLocked: true,
        };
      }

      const rawPayee = (tx.payee || '').trim();
      const rawDesc = (tx.description || '').trim();
      const initialExtPayeeId = rawPayee
        ? (payeeExtIdByLowerName.get(rawPayee.toLowerCase()) ?? null)
        : null;

      const state: WorkingTxState = {
        importedPayee: rawPayee,
        payeeName: rawPayee,
        payeeExternalId: initialExtPayeeId,
        notes: rawDesc,
        amountCents: Math.trunc(Number(tx.amount_cents || 0)),
        mccCode: extractedMcc,
        categoryExternalId: null,
        matchedCategoryId: null,
      };

      // 2. Local custom rules (first match wins)
      for (const rule of customRules) {
        if (rule.conditions_json.length === 0) continue;
        const matched =
          rule.conditions_op === 'or'
            ? rule.conditions_json.some((c) => evaluateCustomCondition(c, state))
            : rule.conditions_json.every((c) => evaluateCustomCondition(c, state));
        if (!matched) continue;
        if (rule.target_category_id !== null && categoryById.has(rule.target_category_id)) {
          return {
            categoryId: rule.target_category_id,
            source: 'custom_rule',
            normalizedPayee: '',
            mccCode: extractedMcc,
            skippedLocked: false,
          };
        }
      }

      // 3. Actual Budget synced rules: pre -> main -> post
      let normalizedPayee = '';
      for (const stage of ['pre', 'main', 'post'] as const) {
        for (const rule of actualByStage[stage]) {
          if (rule.conditions_json.length === 0 || rule.actions_json.length === 0) continue;
          const matched =
            rule.conditions_op === 'or'
              ? rule.conditions_json.some((c) =>
                  evaluateActualCondition(c, state, payeeNameByExtId),
                )
              : rule.conditions_json.every((c) =>
                  evaluateActualCondition(c, state, payeeNameByExtId),
                );
          if (!matched) continue;

          for (const action of rule.actions_json) {
            if (action.op !== 'set') continue;
            const field = (action.field ?? '').toLowerCase();
            if (field === 'payee' && typeof action.value === 'string' && action.value.trim()) {
              const extId = action.value.trim();
              const resolvedName = payeeNameByExtId.get(extId) ?? extId;
              state.payeeExternalId = extId;
              state.payeeName = resolvedName;
              normalizedPayee = resolvedName;
            } else if (field === 'category') {
              if (rule.target_category_id !== null && categoryById.has(rule.target_category_id)) {
                state.matchedCategoryId = rule.target_category_id;
              } else if (typeof action.value === 'string' && action.value.trim()) {
                const cat = actualCategoryByExtId.get(action.value.trim());
                if (cat) {
                  state.categoryExternalId = cat.external_id;
                  state.matchedCategoryId = cat.id;
                }
              }
            } else if (field === 'notes' && typeof action.value === 'string') {
              state.notes = action.value;
            }
          }
        }
      }

      if (state.matchedCategoryId !== null) {
        return {
          categoryId: state.matchedCategoryId,
          source: 'actual_rule',
          normalizedPayee,
          mccCode: extractedMcc,
          skippedLocked: false,
        };
      }

      // 4. SimpleFIN MCC extraction & lookup
      if (extractedMcc) {
        const mccBucket = mapMccToCanonicalBucket(extractedMcc);
        if (mccBucket) {
          const resolvedId = resolveBucketCategoryId(
            mccBucket,
            activeActualCategories,
            builtinByLowerName,
          );
          if (resolvedId !== null) {
            return {
              categoryId: resolvedId,
              source: 'mcc',
              normalizedPayee,
              mccCode: extractedMcc,
              skippedLocked: false,
            };
          }
        }
      }

      // 5. Curated built-in keyword fallback
      const kwBucket = matchKeywordBucket(state.payeeName || state.importedPayee, state.notes);
      if (kwBucket) {
        const resolvedId = resolveBucketCategoryId(
          kwBucket,
          activeActualCategories,
          builtinByLowerName,
        );
        if (resolvedId !== null) {
          return {
            categoryId: resolvedId,
            source: 'keyword',
            normalizedPayee,
            mccCode: extractedMcc,
            skippedLocked: false,
          };
        }
      }

      // 6. Uncategorized
      return {
        categoryId: null,
        source: 'none',
        normalizedPayee,
        mccCode: extractedMcc,
        skippedLocked: false,
      };
    },
  };
}
