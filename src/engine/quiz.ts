import type { Ghost, Mechanics } from '../data/types'
import {
  de,
  fitsToo,
  isEvidenceList,
  isFeminine,
  le,
  mentionsEvidence,
  MIMIC,
  namesGhost,
  needsEvidence,
  numbersFit,
  restatedBy,
  reverseTells,
  speedValues,
  standardSanity,
  standardSpeed,
  TESTS_PER_GHOST,
  tellNumbers,
  thresholds,
  withoutEvidenceAsides,
  zeroTests,
  type Card,
  type CardKind,
  type CoachNote,
} from './cards'
import { sanityFamily, speedFamily } from './families'
import { fr, NBSP, NNBSP, redactGhostName as redact } from './format'
import { entityMentions } from './mentions'
import { createRng, hashString, pick, sample, shuffle, weightedPick, type Rng } from './random'
import { buildSoloQuiz } from './solo'

/**
 * Le quiz porte sur ce qui sert quand les preuves manquent : comportements, vitesses, seuils, tests.
 * Les preuves elles-mêmes (lesquelles, obligatoires, combinaisons) restent dans le codex : le journal du jeu les donne.
 */
export type QuizTopic = 'behavior' | 'speed' | 'sanity' | 'zero' | 'expert' | 'mechanics'

export const QUIZ_TOPICS: { id: QuizTopic; label: string; description: string }[] = [
  { id: 'behavior', label: 'Comportements', description: 'Reconnaître une entité à ses signes et à ses capacités' },
  { id: 'speed', label: 'Vitesse et ligne de vue', description: 'Vitesses de chasse et accélération en ligne de vue' },
  { id: 'sanity', label: 'Seuils de chasse', description: 'À quelle santé mentale chaque entité peut chasser' },
  { id: 'zero', label: 'Tests sans preuve', description: 'Confirmer, éliminer ou départager deux entités' },
  { id: 'expert', label: 'Questions expertes', description: 'Questions rédigées pour chaque entité' },
  { id: 'mechanics', label: 'Mécaniques et idées reçues', description: 'Vrai ou faux sur les mécaniques du jeu' },
]

/** Thèmes cochés à l'ouverture du quiz. */
export const DEFAULT_TOPICS: QuizTopic[] = ['behavior', 'speed', 'sanity', 'zero']

export interface Choice {
  id: string
  label: string
}

export interface Question {
  id: string
  topic: QuizTopic
  ghostId?: string
  prompt: string
  quote?: string
  multi: boolean
  choices: Choice[]
  correct: string[]
  explain: string
  cardId?: string
  /** une précision au crayon sous l'énoncé (aucune question composée n'en a besoin aujourd'hui : un départage nomme l'entité dans chaque réponse) */
  note?: string
  /** une question qui complète une série sur une liste d'entités (QuizOptions.fillUp) : elle peut en nommer d'autres */
  beyond?: boolean
}

export interface QuizOptions {
  topics: QuizTopic[]
  ghosts: Ghost[]
  allGhosts: Ghost[]
  mechanics: Mechanics
  count: number
  rng: Rng
  /** maîtrise 0..1 par entité : les entités faibles sortent plus souvent */
  mastery?: Record<string, number>
  /**
   * Toutes les questions portent sur les entités de la série, jamais sur une entité proche (la série sur les
   * entités déjà étudiées : un débutant ne trouve pas pour bonne réponse une entité qu'il n'a jamais vue).
   */
  onlyListed?: boolean
  /**
   * Avec onlyListed : s'il n'y a pas `count` questions sur les entités de la série, la copie se complète de
   * questions sur toutes les entités, placées à la fin et marquées `beyond` (la page le dit à la première).
   */
  fillUp?: boolean
}

/** Ce que buildQuiz et les cartes de révision ajoutent aux options pour composer une question. */
export interface Ctx extends QuizOptions {
  /**
   * Une entité de la liste à proposer parmi les mauvaises réponses d'une question qui porte sur une entité qu'on
   * confond avec elle (une copie sur une partie des entités : la bonne réponse n'est pas le seul nom de la liste).
   */
  offer?: Ghost
  /**
   * Les entités de la série quand elle n'en couvre qu'une partie (« les moins maîtrisées »), ou celles des
   * autres cartes de la séance de révision : les mauvaises réponses les prennent d'abord. Sinon la bonne
   * réponse serait souvent le seul nom familier parmi les choix.
   */
  pool?: ReadonlySet<string>
  /**
   * Au plus autant de mauvaises réponses prises dans `pool` (la révision : deux), les autres parmi toutes
   * les entités qui conviennent. Sans limite, une séance sur quelques entités montrerait toujours les mêmes
   * quatre noms.
   */
  poolMax?: number
  /** Au moins autant (la révision : une) : le nombre pris dans `pool` se tire entre poolMin et poolMax. */
  poolMin?: number
  /**
   * Les entités déjà étudiées hors de `pool` (la révision : celles des séances précédentes) : les autres
   * mauvaises réponses les prennent d'abord, pour qu'un nom hors de la séance ne soit pas d'office faux.
   */
  known?: ReadonlySet<string>
  /** Des entités à ne pas reprendre s'il en reste assez d'autres (une carte qui revient avec le même énoncé). */
  avoid?: ReadonlySet<string>
}

export type Gen = (g: Ghost, ctx: Ctx) => Question | null

export const known = (g: Ghost) => g.speed.min >= 0
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
export const uncap = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)
/** Un corrigé ne commence jamais par « Mais » (reste d'une phrase dont on a retiré le début). */
export const noLeadingMais = (s: string) => cap(s.replace(/^Mais\s+/u, ''))

/**
 * Un choix d'entité : son nom seul. « Esprit (Spirit) » face à « Revenant » serait la seule réponse avec une
 * parenthèse ; le nom anglais reste dans le corrigé (voir called) et sur la fiche.
 */
function ghostChoice(g: Ghost): Choice {
  return { id: g.id, label: g.name }
}

/** Le nom d'une entité en tête de corrigé, avec son nom anglais quand il diffère (« Esprit (Spirit) »). */
export const called = (g: Ghost) => (g.name !== g.nameEn ? `${g.name} (${g.nameEn})` : g.name)

/** Le texte nomme-t-il cette entité (y compris entre « ») ? */
const names = namesGhost

/**
 * « Change d'entité imitée », « Copie la vitesse… » : cité, un signe du Mimic qui parle de copie souffle
 * « Mimic » à qui lit l'anglais, comme son nom.
 */
export const leaksMimic = (text: string, g: Ghost) => g.id === MIMIC && /imit|copi/iu.test(text)

/**
 * Une citation prête à poser : caviardée, sans aparté qui passe par une preuve. Null si elle passe
 * encore par une preuve, ou si elle nomme l'entité entre « » (le caviardage n'y touche pas).
 */
export function quoteFor(text: string, g: Ghost): string | null {
  const quote = redact(withoutEvidenceAsides(text), g)
  return needsEvidence(quote) || names(quote, g) || leaksMimic(quote, g) ? null : quote
}

/** Calculé une fois par entité : les fiches ne changent pas, seul le tirage varie. */
function perGhost<T>(f: (g: Ghost) => T): (g: Ghost) => T {
  const cache = new WeakMap<Ghost, T>()
  return (g) => {
    if (!cache.has(g)) cache.set(g, f(g))
    return cache.get(g)!
  }
}

/**
 * « Elle ne poursuit que sa cible » ne peut pas parler du Démon : le pronom trahirait la mauvaise réponse
 * (ou la bonne). « Il faut », « il y a » ne désignent personne. Le pronom sujet en tête de phrase décide :
 * dans « Il chasse dès 60 % si la lumière (40 % si elle est allumée)… », « elle » est la lumière.
 */
export function pronounClash(text: string, g: Ghost): boolean {
  const lead = LEAD_MASC.test(text) ? 'm' : LEAD_FEM.test(text) ? 'f' : null
  if (lead) return lead !== (isFeminine(g.name) ? 'f' : 'm')
  const object = objectPronoun(text)
  const fem = ANY_FEM.test(text) || object.fem
  const masc = ANY_MASC.test(text) || object.masc
  return isFeminine(g.name) ? masc && !fem : fem && !masc
}
const LEAD_MASC = /^(?:Ils?|Lui)\b(?!\s+(?:faut|suffit|y\s+a)\b)/u
// « Seule à fermer une porte… », « Encensée, … » : l'accord dit le genre comme un pronom
const LEAD_FEM = /^(?:Elles?\b|(?:Seule\s+à|Encensée)(?!\p{L}))/u
// « près d’elle », « qu’il » : le pronom collé à l’apostrophe compte aussi
const ANY_FEM = /(?:^|[\s(’'])[Ee]lles?\b/u
const ANY_MASC = /(?:^|[\s(’'])(?:[Ii]ls?|[Ll]ui)\b(?!\s+(?:faut|suffit|y\s+a)\b)/u
/**
 * Le pronom complément dit le genre lui aussi : « l'encens le piège dans sa pièce », « ce qui le rend plus visible »
 * ne se disent ni de la Banshee, ni de « cette entité ». Devant un verbe seulement : « le piège », « la porte », un
 * nom après son article, ne désignent personne.
 */
const OBJECT_VERBS = '(?:rend|rendent|piège|piègent|bloque|bloquent|enferme|enferment|ralentit|ralentissent|aveugle|aveuglent|désoriente|désorientent|repousse|repoussent|attire|attirent|trahit|trahissent|distingue|distinguent|force|forcent|empêche|empêchent)'
const OBJECT_BEFORE = '(?:qui|encens|sel|crucifix|flammes?|lumières?|joueurs?|et|ne)'
export const OBJECT_MASC = new RegExp(`(?<!\\p{L})${OBJECT_BEFORE}\\s+le\\s+${OBJECT_VERBS}(?!\\p{L})`, 'iu')
export const OBJECT_FEM = new RegExp(`(?<!\\p{L})${OBJECT_BEFORE}\\s+la\\s+${OBJECT_VERBS}(?!\\p{L})`, 'iu')
/** Cherché une fois par phrase : les mêmes phrases des fiches reviennent à chaque tirage, pour chaque entité. */
const objectPronouns = new Map<string, { masc: boolean; fem: boolean }>()
function objectPronoun(text: string): { masc: boolean; fem: boolean } {
  let v = objectPronouns.get(text)
  if (!v) {
    if (objectPronouns.size > 20_000) objectPronouns.clear()
    objectPronouns.set(text, (v = { masc: OBJECT_MASC.test(text), fem: OBJECT_FEM.test(text) }))
  }
  return v
}

/**
 * Les mauvaises réponses que le pronom de l'énoncé n'écarte pas d'emblée (« moins elle a de chances » :
 * pas d'entité masculine). Un pronom qui ne colle pas à g lui-même désigne autre chose : on n'en tient pas compte.
 */
export function sameGender(statement: string, g: Ghost): (o: Ghost) => boolean {
  if (pronounClash(statement, g)) return () => true
  return (o) => !pronounClash(statement, o)
}

/* ---------- une seule bonne réponse : écarter les mauvaises réponses qui pourraient aussi convenir ---------- */

/**
 * Trois mauvaises réponses plausibles (entités souvent confondues avec g), qui ne collent pas à l'énoncé
 * et dont le genre ne contredit pas un pronom de l'énoncé. Une entité nommée dans l'énoncé (« la Banshee
 * est elle aussi féminine ») n'est jamais une mauvaise réponse.
 */
function pickDistractors(g: Ghost, statement: string, ctx: Ctx, n = 3, also: (o: Ghost) => boolean = () => true): Ghost[] | null {
  const fits = fitsToo(statement, ctx.allGhosts)
  const gender = sameGender(statement, g)
  const pool = ctx.allGhosts.filter((o) => o.id !== g.id && o.id !== MIMIC && !fits(o) && gender(o) && !names(statement, o) && also(o))
  const partners = new Set(g.confusions.map((c) => c.with))
  const shared = (o: Ghost) => o.evidence.filter((e) => g.evidence.includes(e)).length
  const score = (o: Ghost) => (partners.has(o.id) ? 3 : 0) + shared(o)
  return withOffer(ctx, g, pool, n, (rest, k) => sample(ctx.rng, shuffle(ctx.rng, rest).sort((a, b) => score(b) - score(a)).slice(0, k + 3), k))
}

/**
 * n mauvaises réponses prises dans `eligible` (les entités qui peuvent en être une) par `take`. Quand la question
 * porte sur une entité qu'on confond avec une entité de la liste, celle-ci en fait toujours partie
 * (ctx.offer) : null si elle ne peut pas en être une (l'énoncé lui conviendrait aussi, son genre l'écarterait…).
 * Les entités de ctx.pool passent avant les autres (autant qu'il en faut et qu'il y en a, au plus ctx.poolMax,
 * un nombre tiré à partir de ctx.poolMin), puis celles de ctx.known, puis toutes, chaque groupe tiré par
 * `take` ; s'il manque des autres, encore des entités de ctx.pool. Celles de ctx.avoid sont écartées s'il
 * en reste assez. Une série qui ne sort pas de sa liste (ctx.onlyListed) ne prend que des entités de ctx.pool.
 */
function withOffer(ctx: Ctx, g: Ghost, eligible: readonly Ghost[], n: number, take: (rest: readonly Ghost[], k: number) => Ghost[]): Ghost[] | null {
  const must = ctx.offer && ctx.offer.id !== g.id ? ctx.offer : null
  if (must && !eligible.some((o) => o.id === must.id)) return null
  let rest = must ? eligible.filter((o) => o.id !== must.id) : eligible
  const k = must ? n - 1 : n
  if (rest.length < k) return null
  const avoid = ctx.avoid
  if (avoid) {
    const fresh = rest.filter((o) => !avoid.has(o.id))
    if (fresh.length >= k) rest = fresh
  }
  const pool = ctx.pool
  let picked: Ghost[]
  if (pool) {
    picked = []
    const fill = (from: readonly Ghost[], max: number) => {
      const left = from.filter((o) => !picked.includes(o))
      const m = Math.min(max, k - picked.length, left.length)
      if (m > 0) picked = [...picked, ...take(left, m)]
    }
    const listed = rest.filter((o) => pool.has(o.id))
    const others = rest.filter((o) => !pool.has(o.id))
    const most = ctx.poolMax ?? k
    const least = Math.min(ctx.poolMin ?? most, most)
    fill(listed, least < most ? least + Math.floor(ctx.rng() * (most - least + 1)) : most)
    if (!ctx.onlyListed) {
      const known = ctx.known
      if (known) fill(others.filter((o) => known.has(o.id)), k)
      fill(others, k)
    }
    // pas assez d'autres entités : encore des entités de la série
    fill(listed, k)
  } else picked = take(rest, k)
  return picked.length < k ? null : must ? [must, ...picked] : picked
}

export function distinctBy<T>(items: T[], key: (t: T) => string): T[] {
  const seen = new Set<string>()
  return items.filter((i) => {
    const k = key(i)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

const subsetOf = <T,>(a: Set<T>, b: Set<T>) => [...a].every((v) => b.has(v))

/* ---------- des réponses de même forme ---------- */

/** « 50 % », « 1,7 m/s », « 60 s » : un nombre et son unité, rien d'autre. */
const NUMERIC = /^\d+(?:,\d+)?\s?(%|m\/s|s|min|m|°C|ans?)$/u
const unitOf = (label: string): string | null => NUMERIC.exec(label.trim())?.[1] ?? null

/**
 * Ce qui se repère d'un coup d'œil, sans rien savoir du jeu : un chiffre (et s'il ouvre la réponse), un
 * pourcentage, une vitesse, un « · », une parenthèse, un « : » ou un « ; », des « », une flèche, une nuance
 * (« parfois », « toujours », « environ »), un « elle » (face à « la Dayan » dans l'énoncé, la seule réponse
 * au féminin parle d'elle), un « n'accélère pas », un point final. La seule réponse qui en a une (ou la
 * seule qui n'en a pas) se remarque.
 */
const MARKS: readonly RegExp[] = [
  /\d/u,
  /^\d/u,
  /%/u,
  /m\/s/u,
  /·/u,
  /[()]/u,
  /[:;]/u,
  /[«»]/u,
  /→/u,
  /(?<!\p{L})(?:parfois|toujours|rarement|généralement|en général|en moyenne|habituellement|peut-être|surtout|(?<!plus\s)souvent|environ)(?!\p{L})|≈/iu,
  new RegExp(`${ANY_FEM.source}|^(?:Seule\\s+à|Encensée)(?!\\p{L})`, 'u'),
  /n[’']accél(?:ère|èrent) (?:pas|jamais)|sans accél(?:ération|érer)|aucune accélération/iu,
  // une phrase complète (point final) parmi des notes brèves : la seule rédigée autrement se remarque
  /\.$/u,
]
/** La forme d'une réponse : son unité (texte : null), sa longueur, ses marques (un bit par marque). Calculée une fois par libellé. */
interface Shape {
  unit: string | null
  len: number
  marks: number
  /** pour repérer deux réponses identiques à la casse près */
  key: string
}
const shapes = new Map<string, Shape>()
function shapeOf(label: string): Shape {
  let s = shapes.get(label)
  if (!s) {
    const t = label.trim()
    s = { unit: unitOf(t), len: t.length, marks: MARKS.reduce((m, re, i) => (re.test(t) ? m | (1 << i) : m), 0), key: t.toLowerCase() }
    shapes.set(label, s)
  }
  return s
}

/** Longueurs voisines : la plus longue fait au plus 1,6 fois la plus courte (12 caractères d'écart entre réponses courtes). */
export const closeLengths = (min: number, max: number) => max <= 1.6 * min || (max <= 20 && max - min <= 12)

/** Aucune marque ne distingue une seule réponse des autres (ni la seule qui l'a, ni la seule qui ne l'a pas). */
function balancedMarks(marks: readonly number[]): boolean {
  for (let i = 0; i < MARKS.length; i++) {
    const k = marks.filter((m) => m & (1 << i)).length
    if (k === 1 || k === marks.length - 1) return false
  }
  return true
}

/**
 * Une réponse se remarque-t-elle parmi les autres : la seule à porter une marque (un chiffre, une parenthèse, une
 * nuance…), ou la seule à ne pas en porter une que toutes les autres ont ?
 */
export function standsOut(label: string, others: readonly string[]): boolean {
  const own = shapeOf(label).marks
  const theirs = others.map((o) => shapeOf(o).marks)
  for (let i = 0; i < MARKS.length; i++) {
    const k = theirs.filter((m) => m & (1 << i)).length
    if (own & (1 << i) ? k === 0 : k === theirs.length) return true
  }
  return false
}

/**
 * Des réponses qui se ressemblent, pour que la bonne ne se trouve pas à sa forme : toutes des nombres de
 * même unité, ou toutes du texte ; de longueur voisine ; et aucune marque (chiffre, « · », parenthèse,
 * nuance…) qui distingue une seule réponse des autres. Les noms d'entités se jugent à part : un nom ne
 * souffle rien.
 */
export function homogeneous(choices: readonly (string | Choice)[]): boolean {
  const all = choices.map((c) => shapeOf(typeof c === 'string' ? c : c.label))
  if (all.length < 2 || all.some((s) => !s.len || s.unit !== all[0].unit)) return false
  const lens = all.map((s) => s.len)
  if (!closeLengths(Math.min(...lens), Math.max(...lens))) return false
  return !!all[0].unit || all.length < 3 || balancedMarks(all.map((s) => s.marks))
}

export interface Option<T> {
  value: T
  label: string
}

/**
 * Les réponses ajoutées, après les 18 plus plausibles, du côté qui manque (plus longues ou plus courtes que la
 * bonne) : de quoi trouver un groupe dont les marques s'équilibrent au rang demandé.
 */
const EXTRA = 10

/**
 * n mauvaises réponses de même forme que la bonne (voir homogeneous), prises dans `pool`, rangé du plus
 * plausible au moins plausible. Le nombre de mauvaises réponses plus longues que la bonne est tiré au
 * hasard : la bonne n'est ni toujours la plus longue, ni toujours la plus courte. D'abord parmi les réponses
 * qui ont exactement les mêmes marques que la bonne, puis parmi toutes. `fits` refuse un groupe qui ne va
 * pas (deux réponses sur la même entité, le même thème…). Null s'il n'y a pas de quoi faire un groupe.
 *
 * `ranks` : les nombres de mauvaises réponses plus longues acceptés, dans l'ordre où les essayer. Quand la
 * bonne réponse a plusieurs versions (entière, plus courte), l'appelant tire ce nombre une fois et essaie
 * toutes les versions avant d'en accepter un autre (voir byRank) : sinon une bonne réponse longue, faute de
 * mauvaises réponses plus longues, finirait trop souvent la plus longue.
 *
 * `need` : au moins une mauvaise réponse du groupe le vérifie (fits le refuserait sinon) ; la recherche saute
 * d'emblée les groupes qui n'en ont aucune, sans rien changer à celui qu'elle trouve.
 */
export function matching<T>(
  rng: Rng,
  right: string,
  pool: readonly Option<T>[],
  n = 3,
  fits: (chosen: readonly Option<T>[]) => boolean = () => true,
  ranks: readonly number[] = shuffle(rng, [...Array(n + 1).keys()]),
  /** d'abord les réponses aux marques identiques à celles de la bonne (sinon, l'ordre de `pool` seul compte) */
  sameFirst = true,
  need?: (o: Option<T>) => boolean,
): Option<T>[] | null {
  const r = shapeOf(right)
  const usable = distinctBy(
    pool.filter((o) => {
      const s = shapeOf(o.label)
      return o.label !== right && s.unit === r.unit && closeLengths(Math.min(r.len, s.len), Math.max(r.len, s.len))
    }),
    (o) => shapeOf(o.label).key,
  )
  const same = usable.filter((o) => shapeOf(o.label).marks === r.marks)
  const longer = (o: Option<T>) => shapeOf(o.label).len > r.len
  for (const cands of !sameFirst || same.length === usable.length ? [usable] : [same, usable]) {
    // les 18 premières (les plus plausibles) ; s'il y manque de quoi placer la bonne au rang demandé (assez de
    // réponses plus longues, ou plus courtes), les suivantes de ce côté-là : sinon une bonne réponse longue,
    // entourée de réponses plausibles mais courtes, finirait toujours la plus longue
    const head = cands.slice(0, 18)
    const tail = cands.slice(18)
    const more = head.filter(longer).length
    const less = head.length - more
    for (const wanted of ranks) {
      const top = [
        ...head,
        ...(more < wanted + EXTRA ? tail.filter(longer).slice(0, EXTRA) : []),
        ...(less < n - wanted + EXTRA ? tail.filter((o) => !longer(o)).slice(0, EXTRA) : []),
      ]
      const found = search(top, wanted)
      if (found) return found
    }
  }
  return null

  function search(top: readonly Option<T>[], wanted: number): Option<T>[] | null {
    const lens = top.map((o) => shapeOf(o.label).len)
    const marks = top.map((o) => shapeOf(o.label).marks)
    const needed = top.map((o) => !need || need(o))
    // au-delà de la dernière réponse qui vérifie `need`, un groupe qui n'en a pas encore n'en aura jamais
    const lastNeeded = needed.lastIndexOf(true)
    const idx: number[] = []
    // les premiers rangs d'abord ; un groupe trop étalé en longueur ne fait que s'étaler davantage : on coupe
    const step = (start: number, longerCount: number, min: number, max: number, got: boolean): Option<T>[] | null => {
      if (idx.length === n) {
        if (longerCount !== wanted || (!r.unit && !balancedMarks([r.marks, ...idx.map((i) => marks[i])]))) return null
        const chosen = idx.map((i) => top[i])
        return fits(chosen) ? chosen : null
      }
      for (let i = start; i <= top.length - (n - idx.length); i++) {
        if (!got && i > lastNeeded) break
        if (!got && !needed[i] && idx.length === n - 1) continue
        const more = longerCount + (lens[i] > r.len ? 1 : 0)
        const lo = Math.min(min, lens[i])
        const hi = Math.max(max, lens[i])
        if (more > wanted || wanted - more > n - idx.length - 1 || !closeLengths(lo, hi)) continue
        idx.push(i)
        const found = step(i + 1, more, lo, hi, got || needed[i])
        idx.pop()
        if (found) return found
      }
      return null
    }
    return step(0, 0, r.len, r.len, false)
  }
}

/**
 * La première question que `make` arrive à composer, le nombre de mauvaises réponses plus longues que la
 * bonne étant tiré une fois pour toutes : chaque version de la bonne réponse (ou chaque paire à départager)
 * l'essaie avant qu'on se rabatte sur un autre nombre. `order` : les nombres à essayer, dans l'ordre (tirés
 * au hasard sinon).
 */
export function byRank<R>(rng: Rng, make: (ranks: readonly number[]) => R | null, n = 3, order?: readonly number[]): R | null {
  for (const wanted of order ?? shuffle(rng, [...Array(n + 1).keys()])) {
    const found = make([wanted])
    if (found) return found
  }
  return null
}

/**
 * Les nombres de mauvaises réponses plus longues à essayer (voir byRank), quand la bonne réponse n'a qu'une
 * version ou peu de mauvaises réponses plus longues qu'elle : « aucune » (la bonne est la plus longue) seulement
 * si le tirage la met en premier, une fois sur quatre. Sinon, essayée en dernier recours, elle passerait le plus
 * souvent, et la plus longue serait presque toujours la bonne. Null plus souvent : la carte se pose autrement.
 */
export function longestByChance(rng: Rng): number[] {
  const order = shuffle(rng, [0, 1, 2, 3])
  return order[0] === 0 ? order : order.filter((r) => r !== 0)
}

/** Une phrase sans ses apartés entre parenthèses (« N'allume jamais les lumières (interrupteurs, lampes) »). */
export const withoutAsides = (s: string) => s.replace(/\s*\([^()]*\)/gu, '').trim()

/**
 * Des versions plus courtes d'une phrase, qui en gardent le sens : sans ses apartés entre parenthèses, ou
 * sa première partie (première phrase, ou ce qui précède « · » ou « ; »). Elles servent quand la phrase
 * entière serait bien plus longue que les autres réponses.
 */
export function shortened(text: string): string[] {
  const out = new Set<string>()
  const add = (s: string) => {
    const t = s.trim()
    if (t.length >= 25 && t !== text && !/[:,]$/u.test(t)) out.add(t)
  }
  const bare = withoutAsides(text)
  add(bare)
  for (const s of [text, bare]) {
    const sentences = s.split(SENTENCES)
    if (sentences.length > 1) add(sentences[0])
    const [head, ...rest] = s.split(/\s+·\s+|\s*;\s+/u)
    if (rest.length) add(/[.!?…]$/u.test(s) ? endSentence(head) : head)
  }
  return [...out]
}

/** « au-dessus », « ce seuil » : un renvoi à ce qui précède (pas « au-dessus du sol »). */
const POINTER = /(?<!\p{L})(?:au-dessus|en dessous|au-delà)(?!\s+d(?:e|u|es)?(?!\p{L})|\s+d['’])|(?<!\p{L})(?:ce seuil|celui-ci|celle-ci)(?!\p{L})/iu
/** Les propositions d'une phrase : un renvoi n'a de sens qu'avec le nombre de sa proposition. */
const CLAUSES = /\s*(?:[;·:()]|[.!?…](?=\s|$))\s*/u

/**
 * Une version plus courte d'une mauvaise réponse en garde le sens : elle garde des nombres si la phrase
 * entière en a (« L’autre peut chasser très tôt (70 %), mais sans lien avec les flammes » sans « 70 % »
 * devient vraie de toute entité qui chasse tôt), et aucun renvoi (« jamais au-dessus ») n'y reste sans le
 * nombre auquel il renvoie.
 */
export function keepsSense(full: string, short: string): boolean {
  if (short === full) return true
  if (/\d/u.test(full) && !/\d/u.test(short)) return false
  return !short.split(CLAUSES).some((c) => POINTER.test(c) && !/\d/u.test(c))
}

/* ---------- seuils de chasse ---------- */

/**
 * Une valeur par sorte de nombre (seuils, vitesses), calculée la première fois qu'on la demande : une carte de
 * seuil n'attend pas qu'on ait aussi préparé les vitesses.
 */
function byKind<T>(f: (kind: NumberKind) => T): (kind: NumberKind) => T {
  const cache = new Map<NumberKind, T>()
  return (kind) => {
    if (!cache.has(kind)) cache.set(kind, f(kind))
    return cache.get(kind)!
  }
}

/** Une valeur par liste d'entités, calculée une fois. */
function perList<T>(f: (all: readonly Ghost[]) => T): (all: readonly Ghost[]) => T {
  const cache = new WeakMap<readonly Ghost[], T>()
  return (all) => {
    if (!cache.has(all)) cache.set(all, f(all))
    return cache.get(all)!
  }
}

/** Le texte nomme-t-il une entité de la liste ? Une réponse qui nomme la sienne la désignerait. Calculé une fois par texte. */
const namingCache = new WeakMap<readonly Ghost[], Map<string, boolean>>()
export function namesAny(text: string, all: readonly Ghost[]): boolean {
  let cache = namingCache.get(all)
  if (!cache) namingCache.set(all, (cache = new Map()))
  let v = cache.get(text)
  if (v === undefined) cache.set(text, (v = all.some((o) => names(text, o))))
  return v
}

/**
 * Pour chaque entité, les chances de chaque rang de la bonne valeur parmi les quatre (le nombre de valeurs
 * proposées en dessous), choisies ensemble pour qu'au fil des questions la bonne valeur soit aussi souvent la
 * plus petite, la deuxième, la troisième que la plus grande. Une valeur basse (l'Obambo calme, 10 % : rien
 * n'est plus bas) ne peut pas être en haut : les autres compensent. Tirée au hasard dans chaque question, la
 * bonne valeur tomberait trop souvent au milieu. `share` : la part des questions posées sur chaque cas.
 */
export function balancedRanks(cases: readonly { id: string; counts: number[]; share: number }[], n = 3): Map<string, number[]> {
  // équilibrage de Sinkhorn : chaque cas garde ses rangs possibles, un rang trop fréquent perd du poids partout
  const w = new Map(cases.map((c) => [c.id, c.counts.map(() => 1 / c.counts.length)]))
  for (let step = 0; step < 60; step++) {
    const total: number[] = Array(n + 1).fill(0)
    for (const c of cases) c.counts.forEach((k, i) => (total[k] += c.share * w.get(c.id)![i]))
    for (const c of cases) {
      const next = w.get(c.id)!.map((x, i) => x / total[c.counts[i]])
      const sum = next.reduce((a, b) => a + b, 0)
      w.set(
        c.id,
        next.map((x) => x / sum),
      )
    }
  }
  return w
}

export const pct = (v: number) => `${v}${NBSP}%`

/** Le seuil et la vitesse de la plupart des entités. */
export const STANDARD_SANITY = 50
export const STANDARD_SPEED = 1.7
/**
 * Les chances qu'une entité au seuil (ou à la vitesse) standard ait sa question en nombres quand on la tire.
 * 22 entités chassent d'habitude à 50 % (20 à 1,7 m/s) : posées à chaque fois, « toujours 50 % » gagnerait
 * presque toujours. Le reste du temps, on demande l'inverse : quelle entité chasse comme une entité standard.
 * Une copie sur une seule entité a sa propre règle (voir solo.ts).
 */
const KEEP_STANDARD_SANITY = 0.08
const KEEP_STANDARD_SPEED = 0.04

/**
 * Le seuil habituel d'une entité, celui que son résumé cite en premier (« 60 % lumière éteinte · … »).
 * Aucun pour un seuil qui change au fil de la partie (« 75 % jeune → 15 % vieux »), sans valeur normale
 * (l'Obambo, calme ou agressif) ou copié (le Mimic).
 */
export function baseSanity(g: Ghost): number | null {
  const h = g.huntSanity
  if (g.id === MIMIC || h.normal < 0 || /→/u.test(h.summary)) return null
  return new RegExp(`^${h.normal}\\s?%`, 'u').test(h.summary) ? h.normal : null
}

/* ---------- les questions en nombres (seuils et vitesses) ---------- */

/**
 * Une question en nombres : la valeur demandée, son énoncé, et ses chances d'être posée quand on tire
 * l'entité. La valeur habituelle (« Quel est le seuil de chasse habituel du Yokai ? »), ou celle d'une
 * condition que le résumé cite (« … du Yokai si quelqu'un parle dans sa pièce ? », 80 %) : ainsi toutes les
 * valeurs proposées en mauvaises réponses sont aussi, parfois, la bonne.
 */
export interface NumberAsk {
  key: string
  kind: NumberKind
  g: Ghost
  value: number
  prompt: string
  weight: number
}
export type NumberKind = 'san' | 'spd'

/** « 65 % si tu bouges à moins de 10 m », « jusqu'à 80 % si… », « 1,96 enragé » : une valeur et sa condition. */
const VALUE_SEGMENT = /^(?:(?:jusqu['’]à|pas avant|dès)\s+)?(\d+(?:,\d+)?)\s?(%|m\/s)?\s+(\S.*)$/u
/** Ce qui suit une valeur sans en être la condition : la suite d'une plage (« à 87 % »), un choix (« ou 1,9 »), « selon… ». */
const NOT_A_CONDITION = /^(?:à|ou|et|-)\s*\d|^selon(?!\p{L})|ligne de vue|[<>]/u

/** Les valeurs d'un résumé (« 50 % · 65 % si tu bouges… · 45 % immobile ») autres que la valeur habituelle. */
function conditionalValues(summary: string, unit: '%' | 'm/s', own: ReadonlySet<number>, base: number | null): { value: number; condition: string }[] {
  const out: { value: number; condition: string }[] = []
  for (const part of summary.split(/\s+·\s+|\s*→\s*|,\s+(?=\d)/u)) {
    const m = VALUE_SEGMENT.exec(part.trim())
    if (!m || (unit === '%' ? m[2] !== '%' : m[2] === '%')) continue
    const value = Number(m[1].replace(',', '.'))
    const condition = m[3].trim().replace(/[.;,]$/u, '')
    if (!own.has(value) || value === base || (unit === '%' && value >= 100) || NOT_A_CONDITION.test(condition)) continue
    if (!out.some((o) => o.value === value)) out.push({ value, condition })
  }
  return out
}

/**
 * Dans un énoncé qui nomme déjà l'entité, « près de l'entité » se dit « près d'elle » ou « près de lui » : les
 * résumés des fiches écrivent « l'entité » (ils se citent aussi là où un pronom soufflerait la réponse).
 */
function selfRef(condition: string, g: Ghost): string {
  const fem = isFeminine(g.name)
  return condition.replace(/(?<!\p{L})de l['’]entité(?!\p{L})/gu, fem ? 'd’elle' : 'de lui').replace(/(?<!\p{L})que l['’]entité(?!\p{L})/gu, fem ? 'qu’elle' : 'que lui')
}

/** La fin d'un énoncé pour une condition du résumé (« enragé » → « en état enragé », « immobile » → « si tu restes immobile près d'elle »). */
function askWhen(condition: string, g: Ghost): string {
  const c = selfRef(condition.trim(), g)
  if (/^(?:normal|enragé|affaibli|calme|agressif)$/u.test(c)) return ` en état ${c}`
  if (c === 'jeune') return ' encore jeune'
  if (c === 'vieux') return ' devenu vieux'
  if (/^(?:si\s+)?immobile(?: près (?:d’elle|de lui))?$/u.test(c)) return ` si tu restes immobile près ${isFeminine(g.name) ? 'd’elle' : 'de lui'}`
  // « 1,7 m/s de loin · 2,25 m/s si tu bouges, 1,2 si immobile » : les deux valeurs valent près de l'entité, l'énoncé le dit
  if (c === 'si tu bouges') return ` si tu bouges près ${isFeminine(g.name) ? 'd’elle' : 'de lui'}`
  if (c === 'loin' || c === 'près') return ` ${c} de sa cible`
  // « 3,0 m/s en te détectant » (le Revenant) : dans un énoncé, « quand il te détecte »
  if (c === 'en te détectant') return ` quand ${isFeminine(g.name) ? 'elle' : 'il'} te détecte`
  if (/^vers\s/u.test(c)) return ` quand ${isFeminine(g.name) ? 'elle' : 'il'} se dirige ${c}`
  if (/^(?:si|près|en|dans|quand|lorsqu|sous|sur)(?!\p{L})/u.test(c)) return ` ${c}`
  return ` (${c})`
}

/** Les questions en nombres sur le seuil d'une entité : l'habituel, puis ceux que son résumé cite sous condition. */
const sanityAsks = perGhost((g): NumberAsk[] => {
  if (g.id === MIMIC) return []
  const base = baseSanity(g)
  const out: NumberAsk[] = []
  if (base != null) {
    // « 60 % lumière éteinte » : la condition du seuil demandé reste dans l'énoncé (« de sa cible » se lit dans le corrigé)
    const condition = g.huntSanity.summary
      .split(/\s+·\s+/u)[0]
      .replace(/^\d+\s?%\s*/u, '')
      .trim()
    // « 50 % normal » (le Gallu) : un seul mot, c'est un état
    const precise = !condition || /^d(?:e|u|es)\s/u.test(condition) ? '' : /^\p{L}+$/u.test(condition) ? ` (en état ${condition})` : ` (${selfRef(condition, g)})`
    out.push({
      key: `q:san:${g.id}`,
      kind: 'san',
      g,
      value: base,
      prompt: `Quel est le seuil de chasse habituel ${de(g.name)}${precise}${NNBSP}?`,
      weight: base === STANDARD_SANITY ? KEEP_STANDARD_SANITY : 1,
    })
  }
  for (const c of conditionalValues(g.huntSanity.summary, '%', thresholds(g), base)) {
    out.push({ key: `q:san:${g.id}:${c.value}`, kind: 'san', g, value: c.value, prompt: `Quel est le seuil de chasse ${de(g.name)}${askWhen(c.condition, g)}${NNBSP}?`, weight: 1 })
  }
  return out
})

/**
 * La vitesse de base du Revenant (1,0 m/s) n'a rien d'« habituel » pour qui le fuit : dès qu'il détecte un joueur, il
 * est à 3,0 m/s. L'énoncé dit quand elle vaut, comme le Codex (« lent tant qu'il ne te détecte pas »). De même la
 * Dayan : 1,7 m/s ne vaut qu'à plus de 10 m de tout joueur (son seuil habituel le dit déjà : « loin d'elle »).
 */
const BASE_SPEED_WHEN: Readonly<Record<string, string>> = { revenant: 'tant qu’il ne détecte personne', dayan: 'quand elle est loin de toi' }

/** Les questions en nombres sur la vitesse d'une entité : l'habituelle, puis celles que son résumé cite sous condition. */
const speedAsks = perGhost((g): NumberAsk[] => {
  if (g.id === MIMIC || !known(g)) return []
  const base = baseSpeed(g)
  const out: NumberAsk[] = []
  if (base != null) {
    out.push({
      key: `q:spd:${g.id}`,
      kind: 'spd',
      g,
      value: base,
      prompt: BASE_SPEED_WHEN[g.id] ? `Quelle est la vitesse de chasse ${de(g.name)} ${BASE_SPEED_WHEN[g.id]}${NNBSP}?` : `Quelle est la vitesse de chasse habituelle ${de(g.name)}${NNBSP}?`,
      weight: base === STANDARD_SPEED ? KEEP_STANDARD_SPEED : 1,
    })
  }
  for (const c of conditionalValues(g.speed.summary, 'm/s', speedValues(g), base)) {
    out.push({ key: `q:spd:${g.id}:${c.value}`, kind: 'spd', g, value: c.value, prompt: `Quelle est la vitesse de chasse ${de(g.name)}${askWhen(c.condition, g)}${NNBSP}?`, weight: 1 })
  }
  return out
})

export const asksOf = (kind: NumberKind, g: Ghost) => (kind === 'san' ? sanityAsks(g) : speedAsks(g))
const ownValues = (kind: NumberKind, g: Ghost) => (kind === 'san' ? thresholds(g) : speedValues(g))
/** À 0,1 m/s près, deux vitesses ne se distinguent ni à l'oreille ni de mémoire : la tolérance des signes (voir nearSpeed). */
const SPEED_APART = 0.1
/** Une vitesse écrite avec son unité, seule ou en suite (« environ 1,15 et 3,45 m/s », « 1,45 / 1,96 m/s »). */
const SPEED_CITED = /(\d+(?:,\d+)?)(?=\s*(?:m\/s|(?:ou|à|et|→|-|\/)\s*[~≈]?\s*\d+(?:,\d+)?\s*m\/s))/gu
/**
 * Les vitesses que les lignes de vitesse d'une fiche donnent pour l'entité en plus de ses vitesses de chasse (voir
 * speedValues) : son maximum en ligne de vue (« environ 2,5 m/s » pour l'Aswang, « environ 2,8 m/s » pour une entité
 * standard, « 2,81 m/s » pour le Kormos), ses vitesses par météo « Lune de sang » (« environ 1,67 m/s… environ 2,25 m/s »
 * pour l'Obambo). « 1,7 m/s » écrit tel quel sur la fiche d'une entité qui ne chasse pas à cette vitesse est la vitesse
 * standard, citée pour comparaison (« un peu plus lente qu'une entité standard (1,7 m/s) ») : pas l'une des siennes.
 */
const citedSpeeds = perGhost((g): number[] => [
  ...new Set(
    [g.speed.summary, ...g.speed.details]
      .flatMap((t) => [...t.matchAll(SPEED_CITED)].map((m) => Number(m[1].replace(',', '.'))))
      .filter((v) => v !== STANDARD_SPEED),
  ),
])
/**
 * Une valeur qu'aucune question en nombres n'offre comme fausse pour g : un seuil qu'il peut avoir ; une vitesse qu'il
 * peut avoir, ou qui en est à 0,1 m/s près. Jusqu'au 7 décembre 2026, seules ses vitesses de chasse exactes étaient
 * écartées : « 1,45 m/s » s'offrait face aux 1,53 m/s de l'Aswang (92 copies sur 300), « 2,25 m/s » face aux 2,21 m/s
 * du Kormos, « 1,36 » et « 1,53 m/s » face aux 1,45 m/s de l'Obambo ; et des vitesses que la fiche donne elle-même pour
 * l'entité se disaient fausses : « 2,25 m/s » pour l'Obambo agressif (sa vitesse par « Lune de sang »), « 1,70 m/s »
 * pour l'Obambo calme (1,67 m/s par « Lune de sang »), « 2,50 m/s » pour l'Aswang (son maximum en ligne de vue).
 * Relevé par la relecture du 3 décembre 2026.
 */
export function neverWrong(kind: NumberKind, g: Ghost): (v: number) => boolean {
  const own = ownValues(kind, g)
  if (kind === 'san') return (v) => own.has(v)
  const speeds = [...own, ...citedSpeeds(g)]
  return (v) => own.has(v) || speeds.some((w) => Math.abs(v - w) <= SPEED_APART + 1e-9)
}
/** Les chances qu'une question tirée sur g soit `a` : une entité standard n'a la sienne que rarement. */
const askShare = (a: NumberAsk) => a.weight / Math.max(1, asksOf(a.kind, a.g).reduce((s, x) => s + x.weight, 0))

/**
 * Les mauvaises valeurs se tirent pour qu'au fil des questions chaque valeur soit proposée en proportion du
 * nombre de fois où elle est la bonne réponse (`mass`, quand on tire chaque entité une fois) : une valeur
 * rare (« 80 % », le Yokai quand on parle) est rarement proposée, « 50 % » souvent ; aucune ne se devine à sa
 * fréquence. Une valeur que l'entité peut avoir n'est jamais proposée, ni une vitesse trop proche de l'une des siennes
 * (voir neverWrong) : les poids (`weight`) s'ajustent par itérations, sur un tirage simulé, pour compenser ces
 * exclusions.
 */
const numberPlan = perList((all) => {
  const plan = (kind: NumberKind) => {
    const asks = all.flatMap((g) => asksOf(kind, g))
    const mass = new Map<number, number>()
    for (const a of asks) mass.set(a.value, (mass.get(a.value) ?? 0) + askShare(a))
    const values = [...mass.keys()].sort((x, y) => x - y)
    const sides = new Map(
      asks.map((a) => {
        const taken = neverWrong(kind, a.g)
        const free = values.filter((v) => !taken(v))
        const below = free.filter((v) => v < a.value)
        const above = free.filter((v) => v > a.value)
        const counts = [0, 1, 2, 3].filter((k) => k <= below.length && 3 - k <= above.length)
        return [a.key, { below, above, counts }]
      }),
    )
    const ranks = balancedRanks(asks.flatMap((a) => (sides.get(a.key)!.counts.length ? [{ id: a.key, counts: sides.get(a.key)!.counts, share: askShare(a) }] : [])))
    const weight = new Map(values.map((v) => [v, mass.get(v)!]))
    const sim = createRng(7)
    const totalMass = values.reduce((t, v) => t + mass.get(v)!, 0)
    for (let round = 0; round < 8; round++) {
      const shown = new Map(values.map((v) => [v, 0]))
      for (const a of asks) {
        const side = sides.get(a.key)!
        if (!side.counts.length) continue
        const w = ranks.get(a.key)
        for (let i = 0; i < SIMULATED; i++) {
          const k = weightedPick(sim, side.counts, (x) => w?.[side.counts.indexOf(x)] ?? 1)
          const picked = [...weightedSample(sim, side.below, k, (v) => weight.get(v)!), ...weightedSample(sim, side.above, 3 - k, (v) => weight.get(v)!)]
          for (const v of picked) shown.set(v, shown.get(v)! + askShare(a) / SIMULATED)
        }
      }
      const totalShown = values.reduce((t, v) => t + shown.get(v)!, 0)
      for (const v of values) weight.set(v, weight.get(v)! * Math.sqrt((mass.get(v)! * totalShown) / totalMass / Math.max(shown.get(v)!, 1e-3)))
    }
    return { weight, sides, ranks }
  }
  return byKind(plan)
})
const SIMULATED = 24

/** n éléments tirés sans remise, chacun selon son poids. */
function weightedSample<T>(rng: Rng, items: readonly T[], n: number, weight: (t: T) => number): T[] {
  const rest = [...items]
  const out: T[] = []
  while (out.length < n && rest.length) {
    const x = weightedPick(rng, rest, weight)
    out.push(x)
    rest.splice(rest.indexOf(x), 1)
  }
  return out
}

/** Les trois mauvaises valeurs d'une question en nombres : le rang de la bonne tiré selon balancedRanks, puis chaque côté selon les fréquences. */
function numberChoices(kind: NumberKind, a: NumberAsk, ctx: Ctx): number[] | null {
  const { weight, sides, ranks } = numberPlan(ctx.allGhosts)(kind)
  const side = sides.get(a.key)
  if (!side || !side.counts.length) return null
  const w = ranks.get(a.key)
  // un peu de hasard pur en plus : même pour une entité qui compense les autres, aucun rang n'est assuré
  const u = 1 / side.counts.length
  const k = weightedPick(ctx.rng, side.counts, (x) => (1 - RANK_CHANCE) * (w?.[side.counts.indexOf(x)] ?? u) + RANK_CHANCE * u)
  const m = (v: number) => weight.get(v) ?? 0
  return [...weightedSample(ctx.rng, side.below, k, m), ...weightedSample(ctx.rng, side.above, 3 - k, m)]
}
const RANK_CHANCE = 0.2

/** La question en nombres tirée sur g (null : pas cette fois, ou pas de question). */
function pickAsk(kind: NumberKind, g: Ghost, ctx: Ctx): NumberAsk | null {
  const asks = asksOf(kind, g)
  if (!asks.length) return null
  const total = asks.reduce((s, a) => s + a.weight, 0)
  let r = ctx.rng() * Math.max(1, total)
  for (const a of asks) {
    r -= a.weight
    if (r < 0) return a
  }
  return null
}

/**
 * Une question en nombres précise : « Quel est le seuil de chasse habituel du Yokai ? », « … du Yokai si quelqu'un
 * parle dans sa pièce ? », « Quelle est la vitesse de chasse habituelle du Raiju ? », « … du Raiju près de
 * l'électronique ? ». Quatre valeurs que le jeu donne : aucune mauvaise réponse n'est une valeur que l'entité peut
 * avoir (« 80 % » face au seuil habituel du Yokai, « 2,5 m/s » face à la vitesse habituelle du Raiju) ; le corrigé
 * donne le résumé et ses conditions. La ligne de vue a sa propre question.
 */
export function numberQuestion(a: NumberAsk, ctx: Ctx): Question | null {
  const g = a.g
  const san = a.kind === 'san'
  const wrong = numberChoices(a.kind, a, ctx)
  if (!wrong) return null
  const label = san ? pct : mps
  return {
    id: a.key,
    topic: san ? 'sanity' : 'speed',
    ghostId: g.id,
    prompt: a.prompt,
    multi: false,
    choices: shuffle(ctx.rng, [{ id: g.id, label: label(a.value) }, ...wrong.map((v) => ({ id: `v:${v}`, label: label(v) }))]),
    correct: [g.id],
    explain: san ? [g.huntSanity.summary, ...g.huntSanity.details.slice(0, 2)].join(' — ') : [g.speed.summary, ...g.speed.details.slice(0, 2)].join(' — '),
    cardId: `g:${g.id}:${san ? 'san' : 'spd'}`,
  }
}

const sanityOfGhost: Gen = (g, ctx) => {
  const a = pickAsk('san', g, ctx)
  return a && numberQuestion(a, ctx)
}

/**
 * Les entités qui ne chassent jamais d'habitude à `value` : aucun de leurs seuils (ou aucune de leurs
 * vitesses) n'est cette valeur, et elles n'y passent pas en chemin (le Thayé, de 75 à 15 %, ni le Moroï,
 * de 1,5 à 2,25 m/s). Jamais le Mimic : il copie.
 */
const neverAt = (all: readonly Ghost[], values: (o: Ghost) => Set<number>, summary: (o: Ghost) => string, value: number, range: (o: Ghost) => boolean) =>
  all.filter((o) => o.id !== MIMIC && values(o).size > 0 && !values(o).has(value) && !range(o) && !/→/u.test(summary(o)))

/**
 * Une entité au seuil standard, posée à l'envers (sans quoi « 50 % » serait presque toujours la bonne
 * réponse) : « Laquelle de ces entités a un seuil de chasse habituel de 50 % ? », face à trois entités qui
 * ont un autre seuil. Les choix sont des noms : leur forme ne souffle rien. Un seul identifiant pour toutes :
 * une fois par série au plus.
 *
 * La bonne réponse est une entité que le coach range parmi les « Normales » (voir sanityFamily) : la Banshee (50 %
 * de sa cible), la Dayan (50 % loin d'elle seulement), le Gallu, le Kormos, le Raiju et le Yokai ont un seuil « qui
 * change » dans le Codex ; les dire « comme une entité standard » le contredirait (relevé le 26 novembre 2026).
 */
const sanityStandard: Gen = (g, ctx) => {
  if (baseSanity(g) !== STANDARD_SANITY || sanityFamily(g) !== 'normale') return null
  const pool = neverAt(ctx.allGhosts, thresholds, (o) => o.huntSanity.summary, STANDARD_SANITY, () => false)
  const wrong = withOffer(ctx, g, pool, 3, (rest, k) => sample(ctx.rng, rest, k))
  if (!wrong) return null
  return {
    id: 'q:san:std',
    topic: 'sanity',
    ghostId: g.id,
    prompt: `Laquelle de ces entités a un seuil de chasse habituel de ${pct(STANDARD_SANITY)}, comme une entité standard${NNBSP}?`,
    multi: false,
    choices: shuffle(ctx.rng, [g, ...wrong]).map(ghostChoice),
    correct: [g.id],
    explain: `${called(g)}${NNBSP}: ${g.huntSanity.summary}. Les autres ont un autre seuil${NNBSP}: ${wrong.map((o) => `${o.name} (${o.huntSanity.summary})`).join(', ')}.`,
    cardId: `g:${g.id}:san`,
  }
}

/** Les résumés d'une sorte (seuil ou vitesse) : leur libellé, qui a une question, ce qui rend un résumé faux pour g. */
interface SummaryKind {
  label: (g: Ghost) => string
  asked: (g: Ghost) => boolean
  /** le résumé de o est faux pour g (ni une valeur commune, ni en partie vrai) */
  apart: (o: Ghost, g: Ghost) => boolean
}
const SUMMARIES: Record<NumberKind, SummaryKind> = {
  san: {
    label: (g) => g.huntSanity.summary,
    // « 50 % » seul (une entité standard) n'a pas de question : il ne serait jamais la bonne réponse
    asked: (g) => g.id !== MIMIC && !standardSanity(g) && thresholds(g).size > 0,
    apart: (o, g) => ![...thresholds(o)].some((v) => thresholds(g).has(v)),
  },
  spd: {
    label: (g) => g.speed.summary,
    asked: (g) => g.id !== MIMIC && known(g) && !standardSpeed(g),
    apart: (o, g) => o.speed.summary !== g.speed.summary && !partlyTrueSpeed(o, g),
  },
}

/** Les mauvaises réponses possibles d'un résumé, dans un ordre tiré au hasard où les plus lourdes passent plus souvent d'abord. */
function summaryPool(kind: NumberKind, g: Ghost, ok: readonly Ghost[], weight: ReadonlyMap<string, number>, rng: Rng): Option<Ghost>[] {
  const k = SUMMARIES[kind]
  return ok
    .filter((o) => o.id !== g.id && k.apart(o, g))
    .map((o) => ({ o, key: Math.pow(rng(), 1 / (weight.get(o.id) ?? 1)) }))
    .sort((a, b) => b.key - a.key)
    .map(({ o }) => ({ value: o, label: k.label(o) }))
}

/**
 * Les trois mauvaises réponses d'un résumé (null : pas cette fois). Les seuils particuliers sont peu nombreux :
 * le plus long (« 50 % · 65 % si tu bouges à moins de 10 m · 45 % immobile ») n'a souvent que des mauvaises
 * réponses plus courtes. Seule plus longue, la bonne réponse ne passe alors qu’une fois sur quatre : sinon
 * « la plus longue » gagnerait trop souvent.
 */
function pickSummaries(kind: NumberKind, g: Ghost, ok: readonly Ghost[], weight: ReadonlyMap<string, number>, rng: Rng): Option<Ghost>[] | null {
  const right = SUMMARIES[kind].label(g)
  // seuils : la bonne réponse la plus longue en dernier recours seulement (elle l'est déjà souvent par force)
  const ranks = kind === 'san' ? [...shuffle(rng, [1, 2, 3]), 0] : undefined
  const wrong = matching(rng, right, summaryPool(kind, g, ok, weight, rng), 3, undefined, ranks, false)
  if (!wrong) return null
  return kind === 'san' && wrong.every((o) => o.label.length < right.length) && !(rng() < LONGEST_KEPT) ? null : wrong
}
const LONGEST_KEPT = 0.25

/**
 * Les entités dont le résumé peut être la bonne réponse d'une question (il a assez de mauvaises réponses de
 * même forme) : seules elles servent de mauvaises réponses, sans quoi un résumé jamais demandé ne serait
 * jamais le bon. Et le poids de chacune parmi les mauvaises réponses, ajusté sur un tirage simulé pour que
 * chaque résumé soit proposé à peu près aussi souvent : un résumé qui va avec beaucoup d'autres (« 1,7 m/s ·
 * … · … ») se verrait sinon surtout faux.
 */
const summaryPlan = perList((all) => {
  const plan = (kind: NumberKind) => {
    const k = SUMMARIES[kind]
    const rng = createRng(1)
    let ok = all.filter((g) => k.asked(g) && !namesAny(k.label(g), all))
    for (;;) {
      const pool = (g: Ghost) => ok.filter((o) => o.id !== g.id && k.apart(o, g)).map((o) => ({ value: o, label: k.label(o) }))
      const next = ok.filter((g) => [0, 1, 2, 3].some((r) => matching(rng, k.label(g), pool(g), 3, () => true, [r])))
      if (next.length === ok.length) break
      ok = next
    }
    // chaque résumé proposé environ trois fois plus souvent qu'il n'est la bonne réponse (une chance sur quatre)
    const weight = new Map(ok.map((o) => [o.id, 1]))
    for (let round = 0; round < 8; round++) {
      const shown = new Map(ok.map((o) => [o.id, 0]))
      const right = new Map(ok.map((o) => [o.id, 0]))
      for (const g of ok) {
        for (let i = 0; i < 20; i++) {
          const wrong = pickSummaries(kind, g, ok, weight, rng)
          if (!wrong) continue
          right.set(g.id, right.get(g.id)! + 1)
          for (const w of wrong) shown.set(w.value.id, shown.get(w.value.id)! + 1)
        }
      }
      for (const o of ok) weight.set(o.id, weight.get(o.id)! * Math.sqrt((3 * Math.max(1, right.get(o.id)!)) / Math.max(1, shown.get(o.id)!)))
    }
    return { ok, weight }
  }
  return byKind(plan)
})

/**
 * Un seuil ou une vitesse particuliers (« 70 % · à toute santé mentale via sa capacité », « 1,7 m/s · 2,5 m/s
 * près de l'électronique ») : son résumé face aux résumés d'autres entités particulières, de même longueur et
 * de même forme, faux pour l'entité. Chaque résumé proposé est aussi, parfois, la bonne réponse, et chacun est
 * proposé à peu près aussi souvent (voir summaryPlan).
 */
export function summaryQuestion(kind: NumberKind, g: Ghost, ctx: Ctx): Question | null {
  const k = SUMMARIES[kind]
  const { ok, weight } = summaryPlan(ctx.allGhosts)(kind)
  if (!ok.includes(g)) return null
  const right = k.label(g)
  const wrong = pickSummaries(kind, g, ok, weight, ctx.rng)
  if (!wrong) return null
  const san = kind === 'san'
  return {
    id: `q:${san ? 'sansum' : 'spdsum'}:${g.id}`,
    topic: san ? 'sanity' : 'speed',
    ghostId: g.id,
    prompt: san ? `Quelle description correspond au seuil de chasse ${de(g.name)}${NNBSP}?` : `Quelle description correspond à la vitesse de chasse ${de(g.name)}${NNBSP}?`,
    multi: false,
    choices: shuffle(ctx.rng, [{ id: g.id, label: right }, ...wrong.map((o) => ({ id: o.value.id, label: o.label }))]),
    correct: [g.id],
    explain: san ? [right, ...g.huntSanity.details.slice(0, 2)].join(' — ') : [g.speed.summary, ...g.speed.details.slice(0, 2)].join(' — '),
    cardId: `g:${g.id}:${san ? 'san' : 'spd'}`,
  }
}


const sanitySummary: Gen = (g, ctx) => summaryQuestion('san', g, ctx)

const earlyHunter: Gen = (g, ctx) => {
  if (g.id === MIMIC || g.huntSanity.high <= 50) return null
  const late = withOffer(
    ctx,
    g,
    ctx.allGhosts.filter((o) => o.id !== MIMIC && o.huntSanity.normal >= 0 && o.huntSanity.high <= 50),
    3,
    (rest, k) => sample(ctx.rng, rest, k),
  )
  if (!late) return null
  return {
    id: `q:early:${g.id}`,
    topic: 'sanity',
    ghostId: g.id,
    prompt: 'La santé mentale moyenne est encore au-dessus de 50 % et une chasse démarre. Laquelle de ces entités peut en être responsable ?',
    multi: false,
    choices: shuffle(ctx.rng, [g, ...late]).map(ghostChoice),
    correct: [g.id],
    explain: `${called(g)}${NNBSP}: ${g.huntSanity.summary}. Les autres ne peuvent pas chasser au-dessus de 50${NBSP}% (hors effets d’objets maudits).`,
    cardId: `g:${g.id}:san`,
  }
}

/** Seuil particulier → entité. Les mauvaises réponses n'ont aucun des seuils cités : une seule peut convenir. */
const sanityProfile: Gen = (g, ctx) => {
  if (g.id === MIMIC || standardSanity(g)) return null
  const mine = thresholds(g)
  if (!mine.size) return null
  const quote = redact(g.huntSanity.summary, g)
  if (names(quote, g)) return null
  const gender = sameGender(quote, g)
  const pool = ctx.allGhosts.filter(
    (o) =>
      o.id !== g.id &&
      o.id !== MIMIC &&
      thresholds(o).size > 0 &&
      ![...thresholds(o)].some((v) => mine.has(v)) &&
      // « 65 % si tu bouges près d'elle » : une entité masculine serait écartée d'emblée
      gender(o),
  )
  // d'abord d'autres seuils particuliers (plus trompeurs), puis des entités à 50 %
  const wrong = withOffer(ctx, g, pool, 3, (rest, k) =>
    [...shuffle(ctx.rng, rest.filter((o) => !standardSanity(o))), ...shuffle(ctx.rng, rest.filter(standardSanity))].slice(0, k),
  )
  if (!wrong) return null
  return {
    id: `q:sanp:${g.id}`,
    topic: 'sanity',
    ghostId: g.id,
    prompt: 'Quelle entité a ce seuil de chasse ?',
    quote,
    multi: false,
    choices: shuffle(ctx.rng, [g, ...wrong]).map(ghostChoice),
    correct: [g.id],
    explain: `${called(g)}${NNBSP}: ${[g.huntSanity.summary, ...g.huntSanity.details.slice(0, 1)].join(' — ')}`,
    cardId: `g:${g.id}:san`,
  }
}

/* ---------- vitesses ---------- */

/**
 * La description de vitesse de o est-elle en partie vraie pour g ? Ses vitesses font toutes partie de
 * celles de g (« 1,7 m/s · accélère en ligne de vue » pour le Raiju, qui reste à 1,7 m/s loin de l'électronique),
 * ou tombent dans la plage de g avec la même ligne de vue (le Moroï passe par 1,7 m/s et accélère en ligne de vue).
 */
function partlyTrueSpeed(o: Ghost, g: Ghost): boolean {
  const theirs = speedValues(o)
  if (subsetOf(theirs, speedValues(g))) return true
  const s = g.speed
  return s.isRange && s.max != null && o.speed.los === s.los && [...theirs].every((v) => v >= s.min && v <= s.max!)
}

/** « 1,7 m/s », « 1,53 m/s », « 3,0 m/s » : une décimale, deux si la vitesse en a deux. */
const decimals = (v: number) => (Math.abs(v * 10 - Math.round(v * 10)) < 1e-9 ? 1 : 2)
export const mps = (v: number) => `${v.toFixed(decimals(v)).replace('.', ',')}${NBSP}m/s`

/**
 * La vitesse habituelle d'une entité, celle que son résumé cite seule en premier (« 1,7 m/s · 2,5 m/s près
 * de l'électronique », « 1,7 m/s de loin · … »). Aucune pour une plage, une vitesse qui change en continu
 * (« 3,0 m/s de loin → 0,4 m/s tout près »), deux vitesses au choix (« 1,5 ou 1,9 m/s ») ou une vitesse
 * copiée (le Mimic).
 */
export function baseSpeed(g: Ghost): number | null {
  if (g.id === MIMIC || !known(g) || g.speed.isRange) return null
  const m = /^(\d+(?:,\d+)?)\s?m\/s(?:\s+de\s+loin)?$/u.exec(g.speed.summary.split(/\s+·\s+/u)[0])
  const v = m ? Number(m[1].replace(',', '.')) : NaN
  return speedValues(g).has(v) ? v : null
}

const speedOfGhost: Gen = (g, ctx) => {
  const a = pickAsk('spd', g, ctx)
  return a && numberQuestion(a, ctx)
}

/**
 * Une entité à la vitesse standard, posée à l'envers (sans quoi « 1,7 m/s » serait presque toujours la
 * bonne réponse) : « Laquelle de ces entités a une vitesse de chasse habituelle de 1,7 m/s ? », face à
 * trois entités qui n'y passent jamais (Revenant, Jumeaux, Aswang, Obambo). Un seul identifiant pour toutes.
 *
 * La bonne réponse est une entité que le coach range parmi les « Normales » (voir speedFamily) : la Dayan (1,7 m/s
 * loin d'elle seulement, voir BASE_SPEED_WHEN), le Djinn, le Raiju, le Kormos et le Gallu « changent de vitesse »
 * dans le Codex ; les dire « comme une entité standard » le contredirait (relevé le 26 novembre 2026).
 */
const speedStandard: Gen = (g, ctx) => {
  if (baseSpeed(g) !== STANDARD_SPEED || speedFamily(g) !== 'normale') return null
  const pool = neverAt(ctx.allGhosts.filter(known), speedValues, (o) => o.speed.summary, STANDARD_SPEED, (o) => o.speed.isRange)
  const wrong = withOffer(ctx, g, pool, 3, (rest, k) => sample(ctx.rng, rest, k))
  if (!wrong) return null
  return {
    id: 'q:spd:std',
    topic: 'speed',
    ghostId: g.id,
    prompt: `Laquelle de ces entités a une vitesse de chasse habituelle de ${mps(STANDARD_SPEED)}, comme une entité standard${NNBSP}?`,
    multi: false,
    choices: shuffle(ctx.rng, [g, ...wrong]).map(ghostChoice),
    correct: [g.id],
    explain: `${called(g)}${NNBSP}: ${g.speed.summary}. Les autres ont une autre vitesse habituelle${NNBSP}: ${wrong.map((o) => `${o.name} (${o.speed.summary})`).join(', ')}.`,
    cardId: `g:${g.id}:spd`,
  }
}

const speedSummary: Gen = (g, ctx) => summaryQuestion('spd', g, ctx)

/**
 * Cinq entités seulement n'accélèrent pas en ligne de vue, dont quatre se le voient demander (voir LOS_TWO_ANSWERS) :
 * posée à chaque fois, « Oui » gagnerait quatre fois sur cinq. Une entité qui accélère n'est demandée qu'une fois sur
 * cinq : « Oui » et « Non » s'équilibrent.
 */
export const KEEP_LOS_YES = 0.2

/**
 * Le Revenant n'a pas l'accélération progressive en ligne de vue, mais il passe d'un coup de 1,0 à 3,0 m/s dès qu'il
 * détecte un joueur, par la vue notamment. « Accélère-t-il quand il te voit ? » a donc deux réponses honnêtes : « Non »
 * (pas de montée progressive, ce que disait le corrigé) et « Oui » (ce que l'élève entend en jeu, et ce que la copie
 * vient de lui apprendre). La question ne se pose pas pour lui : ce qu'il faut savoir se demande par ses vitesses
 * (1,0 puis 3,0 m/s) et par son signe (« accélération instantanée, jamais progressive »).
 */
const LOS_TWO_ANSWERS: ReadonlySet<string> = new Set(['revenant'])

/** La ligne de vue « selon les conditions » (Kormos, Dayan, Raiju…) n'a ni oui ni non ; le Mimic copie ; le Revenant : voir LOS_TWO_ANSWERS. */
export const losAsked = (g: Ghost) => known(g) && g.id !== MIMIC && !g.speed.losVaries && !LOS_TWO_ANSWERS.has(g.id)

/** « X : pendant une chasse, l'entité accélère-t-elle quand elle te voit ? » (null : ni oui ni non pour cette entité). */
export function losQuestion(g: Ghost): Question | null {
  if (!losAsked(g)) return null
  return {
    id: `q:los:${g.id}`,
    topic: 'speed',
    ghostId: g.id,
    // on demande si l'entité accélère, pas si l'accélération est « standard » (Aswang, Jumeaux : particulière)
    prompt: `${g.name}${NNBSP}: pendant une chasse, l’entité accélère-t-elle quand elle te voit (ligne de vue)${NNBSP}?`,
    multi: false,
    choices: [
      { id: 'yes', label: 'Oui, elle accélère en ligne de vue' },
      { id: 'no', label: 'Non, elle n’accélère pas en ligne de vue' },
    ],
    correct: [g.speed.los ? 'yes' : 'no'],
    explain: `${g.speed.summary}. ${g.speed.details[0] ?? ''}`.trim(),
    cardId: `g:${g.id}:spd`,
  }
}

const losOfGhost: Gen = (g, ctx) => {
  if (!losAsked(g) || (g.speed.los && ctx.rng() >= KEEP_LOS_YES)) return null
  return losQuestion(g)
}

/** Les vitesses citées par une entité, hors 1,7 m/s (la vitesse de tout le monde). */
const speeds = (g: Ghost) => new Set([...speedValues(g)].filter((v) => v !== 1.7))

/** Profil de vitesse particulier → entité. Les mauvaises réponses n'ont aucune des vitesses citées. */
const speedProfile: Gen = (g, ctx) => {
  if (!known(g) || g.id === MIMIC || standardSpeed(g)) return null
  const mine = speeds(g)
  const quote = redact(g.speed.summary, g)
  if (names(quote, g)) return null
  const gender = sameGender(quote, g)
  const pool = ctx.allGhosts.filter(
    (o) => o.id !== g.id && o.id !== MIMIC && known(o) && ![...speeds(o)].some((v) => mine.has(v)) && gender(o),
  )
  const wrong = withOffer(ctx, g, pool, 3, (rest, k) =>
    [...shuffle(ctx.rng, rest.filter((o) => !standardSpeed(o))), ...shuffle(ctx.rng, rest.filter(standardSpeed))].slice(0, k),
  )
  if (!wrong) return null
  return {
    id: `q:spdp:${g.id}`,
    topic: 'speed',
    ghostId: g.id,
    prompt: 'En chasse, quelle entité se déplace ainsi ?',
    quote,
    multi: false,
    choices: shuffle(ctx.rng, [g, ...wrong]).map(ghostChoice),
    correct: [g.id],
    explain: `${called(g)}${NNBSP}: ${[g.speed.summary, ...g.speed.details.slice(0, 1)].join(' — ')}`,
    cardId: `g:${g.id}:spd`,
  }
}

/* ---------- comportements ---------- */

// les signes clés résument parfois des propriétés partagées (« vitesse standard ») : on n'utilise ici
// que les signes « 0 preuve » de tybayn, propres à l'entité (k : rang parmi eux)
// k : numéro de carte du signe (le même que sa carte « signe à reconnaître », quand il en a une)
const tellQuotes = perGhost((g) => {
  const numbers = tellNumbers(g)
  return g.tells
    .filter((t) => t.zeroEvidence)
    .map((t) => ({ quote: quoteFor(t.text, g), k: numbers.get(t)! }))
    .filter((t): t is { quote: string; k: number } => t.quote != null)
})

const whichGhostTell: Gen = (g, ctx) => {
  // le Mimic n'est jamais une mauvaise réponse (il copie tout) : parmi les choix, il serait toujours la bonne
  if (g.id === MIMIC) return null
  const tells = tellQuotes(g)
  if (!tells.length) return null
  const { quote, k } = pick(ctx.rng, tells)
  const others = pickDistractors(g, quote, ctx)
  if (!others) return null
  return {
    id: `q:tell:${g.id}:${k}`,
    topic: 'behavior',
    ghostId: g.id,
    prompt: 'Quelle entité correspond à ce signe ?',
    quote,
    multi: false,
    choices: shuffle(ctx.rng, [g, ...others]).map(ghostChoice),
    correct: [g.id],
    explain: `${called(g)}${NNBSP}: ${g.summary}`,
    cardId: reverseTells(g, ctx.allGhosts).some((r) => r.k === k) ? `g:${g.id}:rev:${k}` : `g:${g.id}:tells`,
  }
}

// seules les observations décisives garantissent une réponse unique ; celles qui exigent une preuve
// (D.O.T.S du Goryo, empreintes de l'Obake) n'existent pas sans preuve
const observationQuotes = perGhost((g) =>
  g.observations
    .filter((o) => o.strength === 'definitive' && !o.requires)
    .map((o) => ({ o, quote: quoteFor(o.text, g) }))
    .filter((x): x is { o: Ghost['observations'][number]; quote: string } => x.quote != null),
)

const observationQuestion: Gen = (g, ctx) => {
  if (g.id === MIMIC) return null
  const obs = observationQuotes(g)
  if (!obs.length) return null
  const { o, quote } = obs[Math.floor(ctx.rng() * obs.length)]
  const others = pickDistractors(g, quote, ctx)
  if (!others) return null
  return {
    id: `q:obs:${g.id}:${g.observations.indexOf(o)}`,
    topic: 'behavior',
    ghostId: g.id,
    prompt: 'Sur le terrain, tu observes ceci. De quelle entité s’agit-il ?',
    quote,
    multi: false,
    choices: shuffle(ctx.rng, [g, ...others]).map(ghostChoice),
    correct: [g.id],
    // pourquoi l'observation désigne l'entité, quand la fiche le dit ; sinon son résumé
    explain: `${called(g)}${NNBSP}: ${o.why ?? g.summary}`,
    cardId: `g:${g.id}:tells`,
  }
}

/** Début d'énoncé qui se lit après « Quelle entité … » (« peut fermer une porte », « ne chasse pas… »). */
const VERB_START = /^(?:Peut|Ne|N['’]|Préfère|Erre|Chasse|Essaie|Change|Copie|A|Attend|Lance|Souffle|S['’]éloigne)\s/u

/** Capacités et comportements « 0 preuve » d'une entité, prêts pour une question (k : rang dans la fiche). */
export function abilityStatements(g: Ghost): { text: string; k: number }[] {
  return [...g.abilities, ...g.behaviors]
    .map((t, k) => ({ t, k }))
    .filter(({ t }) => t.zeroEvidence && !/^(?:Bug|Contrairement)\b/u.test(t.text))
    .map(({ t, k }) => ({ text: withoutEvidenceAsides(t.text), k }))
    .filter(({ text }) => !mentionsEvidence(text))
    .map(({ text, k }) => {
      // la première phrase porte la capacité ; la suite, ses exceptions
      const [first, ...rest] = text.split(/(?<=[.!?])\s+(?=\p{Lu})/u)
      return { text: rest.length && first.length >= 25 ? first : text, k }
    })
    .filter(({ text }) => text.length <= 240)
}

/** Les capacités qui ne nomment pas l'entité entre « » (le caviardage n'y touche pas). */
const abilityItems = perGhost((g) => abilityStatements(g).filter(({ text }) => !names(redact(text, g), g)))

/** « Quelle entité peut … ? » : à partir des capacités et comportements propres à l'entité. */
const abilityOfGhost: Gen = (g, ctx) => {
  if (g.id === MIMIC) return null
  const items = abilityItems(g)
  if (!items.length) return null
  const { text, k } = pick(ctx.rng, items)
  const plain = redact(text, g)
  const others = pickDistractors(g, plain, ctx)
  if (!others) return null
  // « Quelle entité peut fermer une porte… ? » ; une phrase en deux temps (« : », « ; ») reste citée
  const inline = VERB_START.test(plain) && plain.length <= 150 && !/[:;]/u.test(plain)
  return {
    id: `q:abil:${g.id}:${k}`,
    topic: 'behavior',
    ghostId: g.id,
    prompt: inline ? `Quelle entité ${uncap(plain.replace(/[.\s]+$/u, ''))}${NNBSP}?` : 'Quelle entité se comporte ainsi ?',
    quote: inline ? undefined : cap(plain),
    multi: false,
    choices: shuffle(ctx.rng, [g, ...others]).map(ghostChoice),
    correct: [g.id],
    explain: `${called(g)}${NNBSP}: ${uncap(text)}`,
    cardId: `g:${g.id}:tells`,
  }
}

/* ---------- sans preuve : tests et départages ---------- */

/**
 * La correction d'une question sur un test de g (`text`, le test tel qu'écrit sur sa fiche) : pourquoi il
 * désigne g quand la fiche le dit (why), sinon le résumé de la fiche.
 */
export function testExplain(g: Ghost, text: string): string {
  return `Test de confirmation ${de(g.name)}. ${g.confirmationTests.find((t) => t.text === text)?.why ?? g.summary}`
}

// p : rang parmi les tests sans preuve (les premiers ont leur carte)
const zeroTestQuotes = perGhost((g) =>
  zeroTests(g)
    .map((t, p) => ({ ...t, p, quote: quoteFor(t.text, g) }))
    .filter((t): t is { text: string; k: number; p: number; quote: string } => t.quote != null),
)

const zeroTest: Gen = (g, ctx) => {
  if (g.id === MIMIC) return null
  const tests = zeroTestQuotes(g)
  if (!tests.length) return null
  const t = tests[Math.floor(ctx.rng() * tests.length)]
  const gender = sameGender(t.quote, g)
  const others = withOffer(
    ctx,
    g,
    ctx.allGhosts.filter(
      (o) =>
        o.id !== g.id &&
        o.id !== MIMIC &&
        zeroTests(o).length > 0 &&
        // « le Deogen est lui aussi plus visible » : une entité nommée dans le test s'écarte d'un coup d'œil
        !names(t.text, o) &&
        gender(o),
    ),
    3,
    (rest, k) => shuffle(ctx.rng, rest).slice(0, k),
  )
  if (!others) return null
  return {
    id: `q:zero:${g.id}:${t.k}`,
    topic: 'zero',
    ghostId: g.id,
    prompt: 'Ce test, s’il réussit, confirme quelle entité ?',
    quote: t.quote,
    multi: false,
    choices: shuffle(ctx.rng, [g, ...others]).map(ghostChoice),
    correct: [g.id],
    explain: testExplain(g, t.text),
    cardId: t.p < TESTS_PER_GHOST ? `g:${g.id}:test:${t.k}` : `g:${g.id}:tells`,
  }
}

/** Une proposition qui ne parle que des preuves partagées ou différentes. */
const SHARED_EVIDENCE = /\ben commun\b|\bau lieu (?:de|du|des|d['’])|^\s*Mêmes?\b|\bpartagen?t?\b[^.;]*\b(?:orbes?|Spirit Box)\b/iu
/** Termine une phrase reprise d'une fiche (« … (sans pouvoir le rallumer) » → « …). »). */
export const endSentence = (s: string) => cap(/[.!?…]$/u.test(s) ? s : `${s}.`)
/** Coupe un texte en phrases (une phrase commence par une majuscule, « ou un chiffre). */
export const SENTENCES = /(?<=[.!?])\s+(?=[\p{Lu}«\d])/u

/**
 * Le texte d'une confusion sans ce qui parle de preuves (« UV + D.O.T.S en commun », « 3e preuve : … »,
 * « mais le Yurei a les orbes au lieu de l'écriture »), phrase par phrase et proposition par proposition.
 * Chaque phrase gardée se termine par un point, même si on a retiré la proposition qui le portait.
 * Vide si la confusion ne parle que des preuves.
 */
export function confusionWithoutEvidence(why: string): string {
  return why
    .split(SENTENCES)
    .map((s) =>
      s
        .split(/\s*;\s*/u)
        .filter((c) => c.trim() && !mentionsEvidence(c) && !SHARED_EVIDENCE.test(c))
        .join(`${NNBSP}; `)
        .trim(),
    )
    .filter(Boolean)
    .map(endSentence)
    .join(' ')
}

/**
 * « Peut chasser dès 65 % près de l'électronique », « jusqu'à 80 % si l'on parle » : à moitié vrai d'une entité
 * qui chasse déjà à ce niveau (le Démon, à 70 % partout). Une telle phrase n'est jamais une mauvaise réponse
 * pour elle, même si la condition (l'électronique, la voix) ne la concerne pas.
 */
export function huntsAlready(text: string, g: Ghost): boolean {
  const top = Math.max(...thresholds(g))
  if ([...text.matchAll(/(?:dès|jusqu['’]à|à partir de)\s+(\d+)\s?%/gu)].some((m) => top >= Number(m[1]))) return true
  // « peut chasser très tôt », sans nombre : vrai de toute entité qui peut chasser au-dessus de 50 %
  return top > STANDARD_SANITY && EARLY_HUNT.test(text) && !/\d\s?%/u.test(text)
}
const EARLY_HUNT = /chass[^.;·]*(?<!\p{L})(?:tôt|précoce)(?!\p{L})|(?<!\p{L})(?:tôt|précoce)(?!\p{L})[^.;·]*chass/iu

/** Un nom au pluriel (« Les Jumeaux ») ne prend pas la place d'un sujet au singulier sans fausser l'accord. */
export const plural = (g: Ghost) => /^Les\s/u.test(g.name)

/**
 * Ce que la fiche de x dit de l'autre entité seulement, sans preuve : on retire ce qui décrit x
 * (« ; l'Esprit reste à 1,7 m/s », « Toute chasse au-dessus de 35 % exclut l'Ombre »). Sinon, une mauvaise
 * réponse qui ne parle que de x serait vraie pour n'importe quelle paire.
 */
export function partnerClaim(why: string, x: Ghost, partner: Ghost): string {
  const clean = confusionWithoutEvidence(why)
    // « (la Banshee jusqu'à 87 % via sa cible) » : l'aparté sur x s'en va, la phrase reste
    .replace(/\s*\([^()]*\)/gu, (m) => (names(m, x) ? '' : m))
  const kept = clean
    .split(SENTENCES)
    .map((s) =>
      s
        .split(/\s*;\s*/u)
        .filter((c) => !names(c, x))
        .join(`${NNBSP}; `)
        .trim(),
    )
    .filter(Boolean)
    .map((s, i) => endSentence(i === 0 ? s.replace(/^Mais\s+/u, '') : s))
    .join(' ')
  if (kept.length < 30) return ''
  // sans sujet (« Plus loin, 1,7 m/s… »), la phrase pourrait décrire n'importe qui
  if (!names(kept, partner) && !/^(?:Il|Elle|Ils|Elles|Son|Sa|Ses|Lui)\b/u.test(kept)) return ''
  // « Il peut imiter le Cauchemar » ne départage rien
  if (/\b(?:imiter|imite|copier|copie)\b/iu.test(kept)) return ''
  if (plural(partner) && names(kept, partner)) return ''
  // un conseil (« pense plutôt à l'autre »), plusieurs « l'autre », ou un « l'autre » à côté du nom de l'entité
  // (qui deviendra celle de l'énoncé) : on ne saurait plus de qui parle la réponse
  if (/\bpense\s+plutôt\b/iu.test(kept)) return ''
  const vague = kept.match(/(?<!\p{L})l['’]autre(?!\p{L})/giu)?.length ?? 0
  if (vague > 1 || (vague === 1 && names(kept, partner))) return ''
  return kept
}

/**
 * La place du sujet dans une phrase de départage : l'entité dont parle la phrase, que l'énoncé nomme ensuite
 * (voir naming). Un caractère que les fiches n'emploient jamais : « l’autre » d'une fiche (« d'une pièce à
 * l'autre ») reste ce qu'il est.
 */
export const SUBJ = '\u0001'
export const subjects = (text: string) => text.split(SUBJ).length - 1

/** Le texte, où l'entité dont il parle laisse sa place au sujet (SUBJ) : son nom ne souffle jamais la réponse. */
export function asOther(text: string, other: Ghost): string {
  const KEEP = '\u0000'
  return redact(text.replaceAll('cette entité', KEEP), other)
    .replace(/cette entité/gu, SUBJ)
    .replaceAll(KEEP, 'cette entité')
}

/** « au Poltergeist », « à l’Esprit », « à la Banshee » */
const au = (name: string) => le(name).replace(/^le /u, 'au ').replace(/^les /u, 'aux ').replace(/^(?!au |aux )/u, 'à ')

/**
 * La phrase où le sujet devient l'entité de l'énoncé : « La vitesse de ␁ part de 3,0 m/s… » → « La vitesse
 * du Deildegast part de 3,0 m/s… ». Toutes les réponses d'un départage nomment ainsi l'entité demandée : la
 * bonne dit vrai d'elle, les mauvaises disent d'elle ce qui est vrai d'une autre.
 */
export function naming(text: string, g: Ghost): string {
  const s = `(?<![\\p{L}])([Dd]e|[Àà]) ${SUBJ}`
  return text
    .replace(new RegExp(s, 'gu'), (_m, p: string) => {
      const w = /^[Dd]/u.test(p) ? de(g.name) : au(g.name)
      return /^\p{Lu}/u.test(p) ? cap(w) : w
    })
    .replace(new RegExp(`(^|[.!?]\\s+)${SUBJ}`, 'gu'), (_m, lead: string) => `${lead}${cap(le(g.name))}`)
    .replaceAll(SUBJ, le(g.name))
}

/**
 * « est très lent », « reste bloqué », « est le seul à… » : un mot accordé au sujet. Une phrase sur une
 * entité masculine ne se dit pas d'une entité féminine (ni l'inverse) si elle en a un ; « est très rapide »,
 * « plus visible », « presque aveugle » s'accordent avec tout le monde.
 */
const AGREED = /(?<!\p{L})(?:est|reste|devient|redevient|semble|paraît|demeure)\s+(?:(?:très|plus|moins|presque|aussi|bien|encore|alors|toujours|souvent|parfois|quasi|si|tout|vite|pas|jamais)\s+)*(?:(?:le|la|les|un|une)\s+)?(\p{L}+)/giu
const EPICENE = /e$/u
const FEMININE_FORM = /(?:ée|ive|euse|elle|ente|ante|eule|ette|ière|ienne|onne|ise|use)$/u
export function agrees(text: string, from: Ghost, to: Ghost): boolean {
  if (isFeminine(from.name) === isFeminine(to.name)) return true
  for (const m of text.matchAll(AGREED)) {
    const w = m[1].toLocaleLowerCase('fr')
    if (!EPICENE.test(w) || FEMININE_FORM.test(w)) return false
  }
  return !/(?<!\p{L})(?:seule?s?|encensée?s?|bloquée?s?|piégée?s?|attirée?s?)(?!\p{L})/iu.test(text)
}

/**
 * Une phrase de départage dont la forme ne dit pas d'où elle vient. Sans comparatif (« ralentit elle aussi
 * près des joueurs » → « ralentit près des joueurs ») : seule la bonne réponse, tirée de la fiche de X,
 * pouvait se comparer à X. Et le sujet (SUBJ) plutôt qu'un pronom (« Il alterne… », « Lui aussi réagit… »,
 * « Lui non plus… » → « ␁ alterne… », « ␁ réagit… ») ou un possessif (« Sa vitesse va… » → « La vitesse de
 * ␁ va… »), comme les autres réponses : chaque réponse nommera l'entité de l'énoncé à cette place. Pas
 * quand la phrase nomme déjà son entité (elle y deviendra le sujet), ni « Il faut », « Il y a ».
 */
const withoutComparatives = (text: string) =>
  text.replace(/\s+(?:lui|elle|eux|elles)\s+(?:aussi|non\s+plus)(?!\p{L})|\s+(?:aussi|également|non\s+plus)(?!\p{L})/gu, '')
export function plainClaim(text: string, about: Ghost): string {
  // « Lui aussi … le Thayé … » : rien à changer sans casser la phrase
  const lead = /^(?:Lui|Elle)\s+(?:aussi|non\s+plus)\s+/u
  if (names(text, about)) return lead.test(text) ? text : withoutComparatives(text)
  return withoutComparatives(text.replace(lead, `${SUBJ} `))
    .replace(/^(?:Il|Elle)\s+(?!(?:faut|suffit|y\s+a)(?!\p{L}))/u, `${SUBJ} `)
    .replace(POSSESSIVE, (_, det: string, noun: string) => `${det === 'Ses' ? 'Les ' : VOWEL_START.test(noun) ? 'L’' : det === 'Sa' ? 'La ' : 'Le '}${noun} de ${SUBJ}`)
}
/** « Son seuil », « Sa vitesse de chasse », « Ses changements de vitesse » en tête de phrase. */
const POSSESSIVE = /^(Son|Sa|Ses)\s+(\p{L}+(?:\s+de\s+(?:chasse|vitesse))?)(?!\p{L})/u
const VOWEL_START = /^[aeiouyhâàéèêîïôûAEIOUYHÂÀÉÈÊÎÏÔÛ]/u
/** Ce qu'une fiche y dit d'une entité z qu'on confond avec elle (sans preuve, sans ce qui décrit y). */
export interface Claim {
  y: Ghost
  z: Ghost
  text: string
}

/** Toutes les phrases des confusions, de toutes les fiches (jamais sur le Mimic, ni de sa fiche). */
const claimsOf = perList((all) => {
  const byId = new Map(all.map((o) => [o.id, o]))
  const out: Claim[] = []
  for (const y of all) {
    if (y.id === MIMIC) continue
    for (const c of y.confusions) {
      const z = byId.get(c.with)
      if (!z || z.id === y.id || z.id === MIMIC) continue
      const text = partnerClaim(c.why, y, z)
      if (text) out.push({ y, z, text })
    }
  }
  return out
})

/** Un comparatif sans repère (« lui aussi », « non plus ») : lu loin de sa fiche, on ne sait plus à qui il compare. */
const RELATIVE = /(?<!\p{L})(?:aussi|non plus|également|contrairement|comme (?:lui|elle|eux))(?!\p{L})/iu

const wrongClaimCache = new WeakMap<readonly Ghost[], Map<string, (Claim & { label: string })[]>>()

/**
 * Les phrases qui peuvent servir de mauvaise réponse quand la bonne parle de g, avec ou sans leurs apartés :
 * aucune ne parle de g ni ne lui convient (« Il chasse à 1,7 m/s et à 50 % » est vrai du Myling comme du
 * Goryo), et ni leur pronom (« elle », « il ») ni leurs accords ne les écartent d'emblée. L'entité dont parle
 * chaque phrase laisse sa place à g (voir naming) : « Le Poltergeist lance énormément d'objets » face à
 * « l'Esprit », c'est faux de l'Esprit.
 */
export function wrongClaimsFor(g: Ghost, all: readonly Ghost[]): (Claim & { label: string })[] {
  let byGhost = wrongClaimCache.get(all)
  if (!byGhost) wrongClaimCache.set(all, (byGhost = new Map()))
  const cached = byGhost.get(g.id)
  if (cached) return cached
  const out: (Claim & { label: string })[] = []
  const apart = apartFrom(g)
  for (const { claim: c, text, bare } of claimVersions(all)) {
    if (c.z.id === g.id) continue
    if (names(text, g) || pronounClash(text, g) || fitsToo(text, all, true)(g) || numbersFit(text, g) || huntsAlready(text, g) || !agrees(bare, c.z, g)) continue
    // ni une phrase qui touche un thème des signes de g : « il est plus visible que les autres pendant les chasses »
    // (l'Oni) dit du Deogen, plus visible lui aussi, ferait une seconde bonne réponse
    if (!apart(text)) continue
    out.push({ ...c, text, label: naming(bare, g) })
  }
  byGhost.set(g.id, out)
  return out
}

/**
 * Les versions de chaque phrase des confusions qui peuvent servir de mauvaise réponse, quelle que soit
 * l'entité de la question (wrongClaimsFor ne garde ensuite que celles qui lui sont fausses) : calculées une
 * fois par liste. `bare` : la phrase avec « l'autre » à la place de l'entité dont elle parle (voir asOther).
 */
const claimVersions = perList((all) => {
  const out: { claim: Claim; text: string; bare: string }[] = []
  for (const c of claimsOf(all)) {
    // sans ses apartés, mais jamais coupée : « L’autre a une activité d’objets ordinaire » (sans « … et attend 180 s
    // après l’encens ») serait vrai de presque toutes les entités ; ni sans les nombres qui la rendaient fausse
    const versions = [c.text, withoutAsides(c.text)].filter((t) => keepsSense(c.text, t))
    for (const text of distinctBy(versions.map((t) => plainClaim(t, c.z)), (t) => t)) {
      if (text.length < 30) continue
      const bare = asOther(text, c.z)
      // un nom entre « » n'est pas caviardé : il soufflerait de qui parle la phrase ; et la phrase a un seul sujet
      if (names(bare, c.z) || subjects(bare) !== 1) continue
      out.push({ claim: c, text, bare })
    }
  }
  return out
})

/** Une paire à départager : ce que la fiche de x dit de g, et les phrases qui peuvent servir de mauvaises réponses. */
export interface Duel {
  x: Ghost
  /** la bonne réponse entière, puis ses versions plus courtes (aucune n'est la seule à contenir le mot que souffle le nom de g) */
  rights: string[]
  explain: string
  /** score : d'abord ce que la fiche de x dit d'autres entités, puis ce qu'on dit des entités qu'on confond avec x ou g */
  wrong: { option: Option<Ghost>; score: number }[]
}
const duels = new WeakMap<readonly Ghost[], Map<string, Duel[]>>()

/** Les paires utilisables pour g : calculées une fois (les fiches ne changent pas), le tirage vient ensuite. */
export function duelsFor(g: Ghost, all: readonly Ghost[]): Duel[] {
  let byGhost = duels.get(all)
  if (!byGhost) duels.set(all, (byGhost = new Map()))
  const cached = byGhost.get(g.id)
  if (cached) return cached
  const out: Duel[] = []
  const nearG = new Set(g.confusions.map((c) => c.with))
  for (const x of all) {
    if (x.id === g.id || x.id === MIMIC) continue
    const nearX = new Set(x.confusions.map((c) => c.with))
    for (const pair of x.confusions.filter((c) => c.with === g.id)) {
      const claim = partnerClaim(pair.why, x, g)
      if (!claim) continue
      const subject = asOther(plainClaim(claim, g), g)
      // un nom entre « » n'est pas caviardé : il soufflerait la réponse ; et la phrase a un seul sujet
      if (names(subject, g) || subjects(subject) !== 1) continue
      const right = naming(subject, g)
      // la bonne réponse entière, puis ses versions plus courtes qui départagent encore (fausses pour x) : sans ses
      // apartés, rien de ce qu'elle cite ne vaut pour x ; coupée (première phrase, avant « ; »), elle ne lui
      // convient en rien. Sinon une longue bonne réponse, sans mauvaise réponse plus longue, finirait la plus longue
      const bare = withoutAsides(right)
      const apart = (v: string) => (v === bare ? !numbersFit(v, x) && !huntsAlready(v, x) && !restatedBy(v, x, all) : !signFits(v, x, all))
      const rights = distinctBy([right, ...shortened(right)], (v) => v).filter((v, i) => i === 0 || (v.length >= 30 && names(v, g) && apart(v)))
      // ce qu'on dit de x lui-même est la mauvaise réponse la plus utile : « l'Esprit lance énormément d'objets »
      // face à « l'Esprit plutôt que le Poltergeist » ; jamais une phrase qui nomme x ailleurs
      const wrong = wrongClaimsFor(g, all)
        .filter(
          (c) =>
            !names(c.label, x) &&
            // hors de la fiche de x, « non plus » ne compare plus à personne (« aussi » est déjà retiré)
            (c.y.id === x.id || !RELATIVE.test(c.text)) &&
            !rights.includes(c.label),
        )
        .map((c) => ({
          option: { value: c.z, label: c.label },
          score: (c.z.id === x.id ? 8 : 0) + (c.y.id === x.id ? 4 : 0) + (nearX.has(c.z.id) ? 2 : 0) + (nearG.has(c.z.id) ? 1 : 0),
        }))
      if (new Set(wrong.map((w) => w.option.value.id)).size < 3) continue
      const labels = wrong.map((w) => w.option.label)
      // une bonne réponse qui serait la seule à contenir le mot que souffle le nom de g (voir hintAlone) ne se pose
      // jamais : écartée ici une fois pour toutes, plutôt qu'à chaque tirage
      const usable = rights.filter((v) => !hintAlone(g, v, labels))
      if (!usable.length) continue
      // le corrigé garde les deux noms, et ce qui distingue x de son côté
      const full = noLeadingMais(confusionWithoutEvidence(pair.why))
      out.push({ x, rights: usable, wrong, explain: names(full, g) ? full : `${called(g)}${NNBSP}: ${uncap(full)}` })
    }
  }
  byGhost.set(g.id, out)
  return out
}

/** Des réponses sur des entités toutes différentes (une entité, une réponse). */
const distinctGhostsOf = (gs: readonly Ghost[]) => new Set(gs.map((g) => g.id)).size === gs.length
const distinctGhosts = (chosen: readonly Option<Ghost>[]) => distinctGhostsOf(chosen.map((o) => o.value))

/**
 * « Sans preuve, à quoi reconnais-tu g plutôt que X ? » : la bonne réponse est ce que la fiche de X dit de g ;
 * les mauvaises, ce que les fiches disent de X lui-même et d'autres entités (d'abord celles qu'on confond
 * avec X), de même longueur et de même forme. Chaque réponse nomme g à la place de l'entité dont elle parle :
 * toutes se lisent comme une phrase sur g, une seule est vraie. Ni la seule réponse qui contient le mot que
 * souffle le nom de g (« objets » pour le Poltergeist) n'est d'office la bonne.
 */
const distinguish: Gen = (g, ctx) => duelQuestion(g, ctx)

/** Le départage de g, face à n'importe quelle entité qu'on confond avec lui, ou face à `against` seulement. */
export function duelQuestion(g: Ghost, ctx: Ctx, against?: Ghost): Question | null {
  // le Mimic peut copier n'importe quel comportement : une mauvaise réponse pourrait être vraie pour lui ;
  // « Les Jumeaux » à la place d'un sujet au singulier fausserait l'accord
  if (g.id === MIMIC || plural(g)) return null
  // une série qui ne sort pas de sa liste : l'autre entité du départage en fait partie, elle aussi
  const listed = ctx.onlyListed ? ctx.pool : undefined
  const pairs = duelsFor(g, ctx.allGhosts).filter((d) => (!listed || listed.has(d.x.id)) && (!against || d.x.id === against.id))
  if (!pairs.length) return null
  const tries = shuffle(ctx.rng, pairs).map((d) => ({
    d,
    pool: shuffle(ctx.rng, d.wrong)
      .sort((a, b) => b.score - a.score)
      .map((w) => w.option),
  }))
  return byRank(ctx.rng, (ranks) => {
    for (const { d, pool } of tries) {
      for (const right of d.rights) {
        const fits = (chosen: readonly Option<Ghost>[]) => distinctGhosts(chosen) && !hintAlone(g, right, chosen.map((o) => o.label))
        const wrong = matching(ctx.rng, right, pool, 3, fits, ranks, true, hintNeed(g, right))
        if (!wrong) continue
        return {
          id: `q:dist:${d.x.id}:${g.id}`,
          topic: 'zero',
          ghostId: g.id,
          prompt: `Sans preuve, à quoi reconnais-tu ${le(g.name)} plutôt que ${le(d.x.name)}${NNBSP}?`,
          multi: false,
          choices: shuffle(ctx.rng, [{ id: g.id, label: right }, ...wrong.map((o) => ({ id: o.value.id, label: o.label }))]),
          correct: [g.id],
          explain: d.explain,
          cardId: `g:${g.id}:tells`,
        }
      }
    }
    return null
  })
}

/* ---------- questions rédigées ---------- */

const authored: Gen = (g, ctx) => {
  // les questions sur les preuves (lesquelles, obligatoires, combinaisons, réponses à la Spirit Box) restent dans le codex
  const valid = g.quiz.filter(
    (q) =>
      q.choices.length >= 2 &&
      q.answer >= 0 &&
      q.answer < q.choices.length &&
      !mentionsEvidence(q.q) &&
      !mentionsEvidence(q.choices[q.answer]),
  )
  if (!valid.length) return null
  const q = pick(ctx.rng, valid)
  const choices = q.choices.map((label, i) => ({ id: String(i), label }))
  return {
    id: `q:auth:${g.id}:${g.quiz.indexOf(q)}`,
    topic: 'expert',
    ghostId: g.id,
    prompt: q.q,
    multi: false,
    choices: shuffle(ctx.rng, choices),
    correct: [String(q.answer)],
    explain: q.explain,
  }
}

/** Les entités qu'on confond avec x, dans un sens ou dans l'autre (jamais le Mimic). */
export const rivals = perList((all) => {
  const out = new Map<string, Ghost[]>()
  for (const x of all) {
    const ids = new Set([...x.confusions.map((c) => c.with), ...all.filter((o) => o.confusions.some((c) => c.with === x.id)).map((o) => o.id)])
    out.set(
      x.id,
      all.filter((o) => ids.has(o.id) && o.id !== x.id && o.id !== MIMIC),
    )
  }
  return out
})

const GENERATORS: Record<Exclude<QuizTopic, 'mechanics'>, Gen[]> = {
  behavior: [whichGhostTell, observationQuestion, abilityOfGhost],
  speed: [speedOfGhost, speedStandard, speedSummary, losOfGhost, speedProfile],
  sanity: [sanityOfGhost, sanityStandard, sanitySummary, earlyHunter, sanityProfile],
  zero: [zeroTest, distinguish],
  expert: [authored],
}

function trueFalseQuestions(m: Mechanics, rng: Rng): Question[] {
  // les affirmations sur les preuves restent « bon à savoir » : pas de quiz
  return shuffle(
    rng,
    m.trueFalse.filter((tf) => !tf.evidence),
  ).map((tf) => ({
    id: `q:tf:${tf.id}`,
    topic: 'mechanics' as const,
    prompt: 'Vrai ou faux ?',
    quote: tf.claim,
    multi: false,
    choices: [
      { id: 'true', label: 'Vrai' },
      { id: 'false', label: 'Faux' },
    ],
    correct: [tf.answer ? 'true' : 'false'],
    explain: tf.explain,
  }))
}

/** Les questions qui reposent sur un signe de terrain de l'entité (signe clé, observation, test sans preuve). */
const SIGN_FAMILY = /^q:(tell|obs|zero):/

/** Au-delà de cette longueur, une réponse est une phrase (un signe, un résumé), pas un nombre ni un mot. */
const SENTENCE = 12
/**
 * Pour compléter une copie (voir buildQuiz, `ease`) : tirages sans question nouvelle avant d'accepter une question
 * qui reprend une phrase déjà lue dans la copie, puis autant encore avant d'accepter un fait déjà demandé (voir factKeys).
 */
const REPEAT_PATIENCE = 30

/**
 * Une valeur chiffrée (« 180 s », « 2,7 m/s », « 150 à 170 s », « entre 150 et 170 s ») : chaque nombre avec son
 * unité. Une durée se compte en secondes, quelle que soit son écriture (voir duration).
 */
const FACT_VALUES = /(\d+(?:,\d+)?)(?:(?:\s*(?:à|-|–)\s*|\s+et\s+)(\d+(?:,\d+)?))?\s?(%|m\/s|minutes?|min|secondes?|s|m)(?![\p{L}\d/])/gu
/** Des minutes et des secondes (« 2 min 40 plus tard ») : une seule durée. */
const MIN_SEC = /(\d+)\s?min(?:utes?)?\s(\d{1,2})(?![\p{L}\d,/%]|\s?[%°])(?:\s?(?:s|secondes?)(?![\p{L}\d/]))?/gu
/** « 3 minutes », « 3 min » et « 180 s » sont la même durée ; « 30 secondes » et « 30 s » aussi. */
function duration(n: string, unit: string): [string, string] {
  if (unit.startsWith('min')) return [String(Math.round(Number(n.replace(',', '.')) * 60)), 's']
  return [n, unit.startsWith('seconde') ? 's' : unit]
}
/** Un nombre à virgule, même sans son unité (« 1,7 m/s · 1,96 enragé · 1,36 affaibli ») : une vitesse, le plus souvent. */
const DECIMALS = /(?<![\d,])\d+,\d+(?![\d,])/gu
/** Le son entendu (micro, cris) ; le thème « son » des signes compte aussi le possessif (« son seuil »). */
const HEARD = /micro|parabolique|enregistreur|\bcris?\b/iu
/** L'état d'une entité à deux états (l'Obambo calme ou agressif, le Gallu enragé ou affaibli) : un fait à lui seul. */
const STATE = /\bcalme\b|agressi|enragé|affaibli/iu
/** Les thèmes précis d'un fait : ceux des signes (voir NARROW), et la cible d'une chasse (« ne poursuit que sa cible »). */
const FACT_THEMES = (): Theme[] => [...[...NARROW].filter((t) => t !== 'son'), 'cible']
/** Les questions de vitesse et de seuil : leur fait est une valeur. */
const NUMERIC_ASK = /^q:(?:san|spd|sansum|spdsum|early|sanp|spdp|los):/u
/** Les thèmes larges d'un fait : sa vitesse, son seuil (voir SOFT_FACT). */
const BROAD_THEMES: readonly Theme[] = ['vitesse', 'seuil']
/** L'accélération en ligne de vue : un fait à elle seule (« accélère en ligne de vue », puis « accélère-t-elle quand elle te voit ? »). */
const LOS = /ligne de vue/iu
/**
 * Une clé qu'une copie peut reprendre pour se remplir au lieu de sortir de sa liste (voir buildQuiz, `ease`) : la
 * carte d'où vient la question, la vitesse ou le seuil en général (BROAD_FACT : deux vitesses d'une entité à deux
 * valeurs différentes, calme puis agressif, ne demandent pas le même fait) ; et, sur trop peu d'entités pour la
 * copie, l'objet ou le geste (l'encens, le sel…). Une valeur chiffrée, la ligne de vue, un départage, eux, ne
 * reviennent jamais.
 */
export const SOFT_FACT = /^carte:|\|~/u
/** La vitesse ou le seuil en général (voir SOFT_FACT). */
export const BROAD_FACT = /^carte:|\|~(?:vitesse|seuil)$/u

/** Une question de vitesse ou de seuil (« Quelle est la vitesse… ? », « Laquelle chasse dès… ? ») : son fait est une valeur. */
export function numericAsk(id: string): boolean {
  return NUMERIC_ASK.test(id)
}

/**
 * Ce qu'une question demande de l'entité dont elle parle : la carte dont elle vient, chaque valeur chiffrée et
 * chaque objet ou geste précis (l'encens, le sel, une porte…) de son énoncé, de sa citation et de sa bonne
 * réponse (pas des mauvaises, qui parlent d'autres entités). Deux questions sur une même entité qui partagent
 * une clé reposent sur le même fait : « Attend 180 s après un encens » (un signe), puis « l'Esprit attend
 * 180 s après l'encens » (un départage), puis le test du double encensement. Une copie n'en pose qu'une ; une
 * copie sur trop peu d'entités pour ses questions ne reprend qu'une clé « souple » (voir SOFT_FACT), jamais une
 * valeur. Sans entité (vrai ou faux des mécaniques), aucune clé.
 */
export function factKeys(q: Pick<Question, 'ghostId' | 'cardId' | 'prompt' | 'quote' | 'choices' | 'correct'> & Partial<Pick<Question, 'id'>>, names: ReadonlySet<string> = new Set()): string[] {
  const g = q.ghostId
  if (!g) return []
  const right = q.choices.filter((c) => q.correct.includes(c.id) && !names.has(c.label)).map((c) => c.label)
  // une question de vitesse ou de seuil demande une valeur : celle de la réponse (ou du résumé cité), pas la
  // condition de l'énoncé (« si tu bouges à moins de 10 m »)
  const asked = numericAsk(q.id ?? '')
  const text = [asked ? '' : q.prompt, q.quote ?? '', ...right].join(' \n ')
  const keys = new Set<string>()
  if (q.cardId) keys.add(`carte:${q.cardId}`)
  // deux départages d'une même entité (face à deux entités différentes) citent le plus souvent le même trait
  if (q.id?.startsWith('q:dist:')) keys.add(`${g}|départage`)
  // un nombre à virgule se reconnaît sans son unité (« 1,96 » dans un résumé, « 1,96 m/s » dans une réponse) ;
  // une durée, en secondes (« 2 min 40 » et « 160 s », « 3 minutes » et « 180 s »)
  const value = (raw: string, rawUnit: string) => {
    const [n, unit] = duration(raw, rawUnit)
    keys.add(n.includes(',') ? `${g}|${n}` : `${g}|${n} ${unit}`)
  }
  const timed = text.replace(MIN_SEC, (_, m: string, sec: string) => `${Number(m) * 60 + Number(sec)} s`)
  for (const m of timed.matchAll(FACT_VALUES)) {
    value(m[1], m[3])
    if (m[2]) value(m[2], m[3])
  }
  for (const [n] of text.matchAll(DECIMALS)) keys.add(`${g}|${n}`)
  // une vitesse ou un seuil sous condition (« dans le froid », « près de l'électronique ») : la condition n'est pas
  // le fait demandé, la valeur l'est. Un signe sur le froid du Hantu reste un autre fait que sa vitesse au froid
  if (!asked) {
    for (const t of FACT_THEMES()) if (THEMES[t].test(text)) keys.add(`${g}|~${t}`)
    if (HEARD.test(text)) keys.add(`${g}|~son`)
    if (STATE.test(text)) keys.add(`${g}|~état`)
  }
  for (const t of BROAD_THEMES) if (THEMES[t].test(text)) keys.add(`${g}|~${t}`)
  if (LOS.test(text)) keys.add(`${g}|ligne de vue`)
  return [...keys]
}

/**
 * Une copie qui demande au moins autant de questions par entité de sa liste (dix sur quatre entités, vingt sur six)
 * peut reprendre la signature d'une entité en dernier recours, plutôt que de sortir de la liste pour une grande
 * part de ses questions (voir buildQuiz, `soft`).
 */
const CROWDED = 2.5
/** Les signatures déjà lues (voir signatureKeys) : elles ne dépendent que de la fiche. */
const SIGNATURES = new WeakMap<Ghost, ReadonlySet<string>>()
/**
 * La signature d'une entité : les objets, gestes et états de ses signes clés (l'encens de l'Esprit, le sel du
 * Spectre, les objets lancés du Poltergeist, l'état calme ou agressif de l'Obambo), sous les clés de factKeys.
 * Une copie ne la demande qu'une fois, même sur trop peu d'entités pour ses questions (voir buildQuiz, `soft`).
 */
export function signatureKeys(g: Ghost): ReadonlySet<string> {
  let keys = SIGNATURES.get(g)
  if (!keys) {
    const tells = factKeys({ ghostId: g.id, prompt: g.keyTells.join(' \n '), choices: [], correct: [] })
    keys = new Set(tells.filter((k) => SOFT_FACT.test(k) && !BROAD_FACT.test(k)))
    SIGNATURES.set(g, keys)
  }
  return keys
}

/**
 * Construit une série de questions variées, en privilégiant les entités les moins maîtrisées. Une série sur
 * une partie des entités (« les moins maîtrisées ») prend ses mauvaises réponses d'abord parmi elles : la
 * bonne réponse n'est pas le seul nom de la liste parmi les choix. Une liste d'une seule entité a sa propre
 * copie, où chaque question porte sur elle (voir soloCopy et solo.ts) : jamais le tirage par thèmes.
 */
export function buildQuiz(opts: QuizOptions): Question[] {
  if (opts.ghosts.length === 1) return soloCopy(opts)
  const { rng, count } = opts
  // un ancien lien (?topic=evidence) ou un thème inconnu ne casse rien : il est ignoré
  const topics = opts.topics.filter((t) => t === 'mechanics' || t in GENERATORS)
  const out: Question[] = []
  if (!topics.length) return out
  const seen = new Set<string>()
  // une même question ne se pose qu'une fois par copie, même pour deux entités : « La santé mentale moyenne est
  // encore au-dessus de 50 %… » a un identifiant par entité, mais le même énoncé
  const screens = new Set<string>()
  // un signe de terrain ne revient pas sous deux formes dans la copie (un test, puis la même chose en rapport de
  // terrain) : signe, observation ou test sans preuve, un seul par entité
  const signed = new Set<string>()
  const pool = opts.ghosts.length > 1 && opts.ghosts.length < opts.allGhosts.length ? new Set(opts.ghosts.map((g) => g.id)) : null
  const ctx: Ctx = pool ? { ...opts, pool } : opts
  // une série qui ne sort pas de sa liste : ni l'énoncé, ni la citation, ni une réponse ne nomme une entité hors
  // de la liste (« … plutôt que le Gallu ? », « plus tôt qu'un Démon », « Gallu » parmi les choix)
  const strays = pool && opts.onlyListed ? strayCheck(opts.allGhosts.filter((o) => !pool.has(o.id))) : null
  const byId = new Map(opts.allGhosts.map((o) => [o.id, o]))
  const named = (q: Question) =>
    q.choices.every((c) => {
      const o = byId.get(c.id)
      return !!o && c.label === ghostChoice(o).label
    })
  // les phrases déjà lues parmi les réponses de la copie (pas les noms ni les nombres) : une question qui en reprend
  // une passe après les autres, seulement pour compléter la copie (voir deal, `given`), sinon les premières
  // questions d'une copie liraient deux fois les mêmes mauvaises réponses
  const nameLabels = new Set(opts.allGhosts.map((o) => ghostChoice(o).label))
  const sentences = (q: Question) => q.choices.map((c) => c.label).filter((l) => l.length > SENTENCE && !nameLabels.has(l))
  const read = new Set<string>()
  // le même fait d'une entité ne revient pas sous une autre forme dans la copie (voir factKeys), et aucune entité
  // n'en prend plus que sa part : deux questions au plus quand il y a assez d'entités pour la copie, sinon une de
  // plus que la moyenne
  const facts = new Set<string>()
  const asked = new Map<string, number>()
  const listSize = Math.max(1, opts.ghosts.length)
  // assez d'entités pour la copie (de quoi en poser 40 % de plus, deux par entité)
  const roomy = listSize * 2 >= count * 1.2
  const share = roomy ? 2 : Math.ceil(count / listSize) + 1
  const crowded = listSize * CROWDED <= count
  const generators = GENERATORS
  const tf = topics.includes('mechanics') ? trueFalseQuestions(opts.mechanics, rng) : []
  const weight = (g: Ghost) => 1.25 - (opts.mastery?.[g.id] ?? 0)
  let topicIdx = Math.floor(rng() * topics.length)

  /**
   * Tire des questions sur `list` jusqu'à `count` (ou à court d'idées) ; `extra` les marque `beyond`. `ease` : la
   * copie n'a pas pu se remplir autrement. 1 : une carte, la vitesse ou le seuil d'une entité peuvent servir deux
   * fois, sur un autre fait (voir SOFT_FACT), et une phrase déjà lue revient après une série de tirages sans rien
   * d'autre ; 2 : une entité peut aussi dépasser sa part, puis un même fait revenir (voir factKeys).
   */
  const deal = (list: Ghost[], c: Ctx, listed: ReadonlySet<string> | null, stray: ((q: Question) => boolean) | null, extra = false, ease: 0 | 1 | 2 = 0) => {
    let attempts = 0
    let misses = 0
    // ce que la série de tirages sans question nouvelle a déjà fait accepter (au plus `ease`) : 1, une phrase déjà
    // lue ; 2, un fait déjà demandé
    let given = 0
    // une courte liste s'épuise vite : on s'arrête après une longue série de tirages sans question nouvelle
    while (out.length < count && attempts < count * 40 && misses < 120) {
      attempts++
      misses++
      if (given < ease && misses > REPEAT_PATIENCE) {
        given++
        misses = 0
      }
      const topic = topics[topicIdx % topics.length]
      topicIdx++
      let q: Question | null = null
      if (topic === 'mechanics') {
        q = tf.find((t) => !seen.has(t.id) && !stray?.(t)) ?? null
      } else if (list.length) {
        const g = weightedPick(rng, list, weight)
        const gen = pick(rng, generators[topic])
        q = gen(g, c)
        // aucune autre entité de la liste ne pouvait être une mauvaise réponse : la bonne serait le seul nom de la
        // liste parmi les choix. La question porte alors sur une entité qu'on confond avec g, g parmi les mauvaises
        // (sans entité proche qui s'y prête, la question ne se pose pas)
        if (q && listed && named(q) && q.choices.filter((x) => listed.has(x.id)).length === 1) {
          let alt: Question | null = null
          // une série qui ne sort pas de sa liste (onlyListed) : la question ne se pose pas
          if (!c.onlyListed) for (const o of shuffle(rng, rivals(opts.allGhosts).get(g.id) ?? [])) if ((alt = gen(o, { ...c, offer: g }))) break
          q = alt
        }
      }
      if (!q || seen.has(q.id) || screens.has(screenOf(q)) || stray?.(q)) continue
      if (given < 1 && sentences(q).some((l) => read.has(l))) continue
      const keys = factKeys(q, nameLabels)
      // « au-dessus de 50 %, laquelle peut chasser ? » demande le seuil précoce de l'entité, sans l'écrire (65 % pour
      // la Dayan qui te voit bouger) : il compte comme s'il était cité
      const early = q.id.startsWith('q:early:') && q.ghostId ? byId.get(q.ghostId) : undefined
      if (early) for (const v of thresholds(early)) if (v > 50) keys.push(`${early.id}|${v} %`)
      // pour se remplir (ease) : une carte, la vitesse ou le seuil ; sur trop peu d'entités, un objet aussi (voir
      // SOFT_FACT), sauf la signature de l'entité (l'encens de l'Esprit, voir signatureKeys). Sur bien trop peu
      // d'entités (voir CROWDED), elle revient en dernier, après une série de tirages sans rien d'autre
      const own = q.ghostId ? byId.get(q.ghostId) : undefined
      const signature = (k: string) => !!own && signatureKeys(own).has(k) && (!crowded || given < 1)
      const soft = (k: string) => ease > 0 && (BROAD_FACT.test(k) || (!roomy && SOFT_FACT.test(k) && !signature(k)))
      if (keys.some((k) => facts.has(k) && !soft(k) && given < 2)) continue
      if (ease < 2 && q.ghostId && (asked.get(q.ghostId) ?? 0) >= share) continue
      if (q.ghostId && SIGN_FAMILY.test(q.id)) {
        if (signed.has(q.ghostId)) continue
        signed.add(q.ghostId)
      }
      for (const k of keys) facts.add(k)
      if (q.ghostId) asked.set(q.ghostId, (asked.get(q.ghostId) ?? 0) + 1)
      seen.add(q.id)
      screens.add(screenOf(q))
      for (const l of sentences(q)) read.add(l)
      misses = 0
      // typographie française sur ce que l'app compose (les textes des fiches le sont déjà au chargement)
      out.push({ ...q, prompt: fr(q.prompt), explain: fr(noLeadingMais(q.explain)), ...(q.note ? { note: fr(q.note) } : {}), ...(extra ? { beyond: true } : {}) })
    }
  }
  deal(opts.ghosts, ctx, pool, strays)
  // à court de questions : une carte sert une deuxième fois (sur un autre fait, voir SOFT_FACT), une phrase déjà lue
  // parmi les mauvaises réponses revient, plutôt que de laisser la place à une entité hors de la liste
  if (out.length < count) deal(opts.ghosts, ctx, pool, strays, false, 1)
  // pas assez de questions sur la liste pour ces thèmes : la fin de la copie porte sur toutes les entités, comme
  // une copie sur toutes (sans liste à privilégier parmi les mauvaises réponses)
  const beyond = strays && opts.fillUp
  if (beyond && out.length < count) deal(opts.allGhosts, { ...opts, onlyListed: false }, null, null, true)
  // toujours pas assez (peu d'entités, beaucoup de questions) : une entité dépasse sa part, puis un même fait
  // revient, plutôt que de s'arrêter avant le nombre de questions demandé
  if (out.length < count) {
    if (beyond) deal(opts.allGhosts, { ...opts, onlyListed: false }, null, null, true, 2)
    else deal(opts.ghosts, ctx, pool, strays, false, 2)
  }
  return out
}

/**
 * La copie sur une seule entité (« Me tester sur X », ou une liste « déjà étudiées » réduite à une entité) :
 * composée par solo.ts, toutes ses questions portent sur elle. Les vrai ou faux de mécaniques, s'ils sont
 * demandés, gardent leur part de la copie et se glissent entre ses questions. Avec onlyListed, aucune question
 * ne nomme une autre entité ; s'il en manque et que fillUp le permet, la fin de la copie porte sur toutes les
 * entités, marquée `beyond`, comme pour une liste plus longue.
 */
function soloCopy(opts: QuizOptions): Question[] {
  const { rng, count } = opts
  const topics = opts.topics.filter((t) => t === 'mechanics' || t in GENERATORS)
  if (!topics.length) return []
  const own = topics.filter((t) => t !== 'mechanics')
  const tf = topics.includes('mechanics') ? trueFalseQuestions(opts.mechanics, rng) : []
  const share = own.length ? Math.min(tf.length, Math.round(count / topics.length)) : Math.min(tf.length, count)
  const out = own.length
    ? buildSoloQuiz({ ghost: opts.ghosts[0], allGhosts: opts.allGhosts, rng, count: count - share, topics: own, onlyListed: opts.onlyListed })
    : []
  const facts = tf.slice(0, count - out.length).map((q) => ({ ...q, prompt: fr(q.prompt), explain: fr(noLeadingMais(q.explain)) }))
  // l'ordre des questions sur l'entité ne change pas (aucune ne souffle la suivante) : les mécaniques s'y glissent
  for (const f of facts) out.splice(Math.floor(rng() * (out.length + 1)), 0, f)
  if (out.length < count && opts.onlyListed && opts.fillUp && opts.allGhosts.length > 1) {
    const ids = new Set(out.map((q) => q.id))
    const screens = new Set(out.map(screenOf))
    for (const q of buildQuiz({ ...opts, ghosts: opts.allGhosts, onlyListed: false, fillUp: false })) {
      if (out.length >= count) break
      if (ids.has(q.id) || screens.has(screenOf(q))) continue
      ids.add(q.id)
      screens.add(screenOf(q))
      out.push({ ...q, beyond: true })
    }
  }
  return out
}

/**
 * Une question nomme-t-elle l'une de ces entités ? Son nom parmi les réponses, ou annoncé par un article dans
 * l'énoncé, la citation, la précision ou une réponse (voir entityMentions). Le corrigé peut les nommer.
 */
export function strayCheck(outside: readonly Ghost[]): (q: Question) => boolean {
  const labels = new Set(outside.map((o) => ghostChoice(o).label))
  const mentions = (t: string | undefined) => !!t && entityMentions(t, outside).some((m) => typeof m !== 'string')
  return (q) => q.choices.some((c) => labels.has(c.label) || mentions(c.label)) || mentions(q.prompt) || mentions(q.quote) || mentions(q.note)
}

/**
 * Prépare à l'avance ce qui ne dépend que des fiches : les poids des nombres et des résumés (tirages simulés),
 * les phrases des départages, les signes qui peuvent servir de mauvaise réponse. Sans cela, la première série
 * (ou la première carte de seuil, de vitesse) le calcule au moment où l'on appuie. Une étape à la fois, tant
 * que `more()` le permet ; une étape déjà faite ne coûte rien. Renvoie true quand tout est prêt : à rappeler
 * pendant les temps morts (requestIdleCallback) tant qu'il renvoie false. Ne change aucune question.
 */
export function warmQuiz(all: readonly Ghost[], more: () => boolean = () => true): boolean {
  const steps: (() => unknown)[] = [
    () => numberPlan(all)('san'),
    () => numberPlan(all)('spd'),
    () => summaryPlan(all)('san'),
    () => summaryPlan(all)('spd'),
    () => claimVersions(all),
    // les entités que distinguish et signOfGhost interrogent (jamais le Mimic, ni les Jumeaux pour un départage)
    ...all.filter((g) => g.id !== MIMIC && !plural(g)).map((g) => () => duelsFor(g, all)),
    ...all.filter((g) => g.id !== MIMIC).map((g) => () => signVersions(g, all)),
  ]
  for (const step of steps) {
    if (!more()) return false
    step()
  }
  return true
}

/* ==========================================================================
   Les cartes de révision posées en QCM
   ========================================================================== */

export interface CardQuizContext {
  allGhosts: Ghost[]
  mechanics: Mechanics
  /** les notes du carnet (cartes « note ») */
  notes?: readonly CoachNote[]
  /** le jour (dayKey) : une carte garde les mêmes choix toute la journée, même si la page se redessine */
  day: string
  /**
   * Les entités des autres cartes de la séance (les mêmes du début à la fin de la séance) : une ou deux
   * d'entre elles (le nombre se tire, CARD_PEERS au plus) passent parmi les mauvaises réponses, pour que
   * l'entité de la carte précédente ne soit pas le seul nom familier, ni toujours la bonne réponse ; les autres
   * viennent des entités déjà étudiées (known), puis de toutes, pour que les QCM d'une séance ne montrent pas
   * toujours les mêmes noms.
   */
  peers?: readonly string[]
  /**
   * Les entités déjà étudiées (des cartes déjà vues) qui ne sont pas de la séance, les mêmes du début à la fin
   * de la séance : les mauvaises réponses qui ne viennent pas de la séance les prennent d'abord, pour qu'un nom
   * hors de la séance ne soit pas d'office faux ni inconnu.
   */
  known?: readonly string[]
  /**
   * Combien de fois la carte est déjà passée aujourd'hui (0 : première fois). Une carte qui revient se pose
   * autrement que la fois d'avant quand c'est possible : même savoir, dans l'autre sens ou avec un autre
   * énoncé, et d'autres choix.
   */
  pass?: number
  /**
   * Combien de fois la carte a été répondue avant aujourd'hui : d'un jour à l'autre aussi, elle alterne ses
   * deux façons de se poser (voir questionForCard).
   */
  seen?: number
}

/** Au plus autant d'entités de la séance parmi les mauvaises réponses d'une carte, au moins une : le nombre se tire. */
export const CARD_PEERS = 2

const CARD_TOPIC: Record<CardKind, QuizTopic> = {
  sanity: 'sanity',
  speed: 'speed',
  tells: 'behavior',
  reverse: 'behavior',
  test: 'zero',
  fact: 'mechanics',
  note: 'expert',
}

/** Le tirage d'une carte pour un jour donné : mêmes choix, dans le même ordre, à chaque affichage. */
const cardRng = (cardId: string, day: string): Rng => createRng(parseInt(hashString(`${cardId}|${day}`), 36))

/**
 * Les vitesses citées par un signe (hors 1,7 m/s, celle de tout le monde) sont-elles à 0,1 m/s près celles
 * de o ? « 1,5 ou 1,9 m/s » (Jumeaux) ne prend pas pour mauvaise réponse l'Obambo (≈ 1,45 et 1,96 m/s).
 */
export function nearSpeed(text: string, o: Ghost): boolean {
  // « ~1,5 ou ~1,9 m/s » : le signe d'approximation devant la seconde valeur ne cache pas la première
  const cited = [...text.matchAll(/(\d+,\d+)(?=\s*(?:m\/s|(?:ou|à|et|→|-)\s*[~≈]?\s*\d+(?:,\d+)?\s*m\/s))/gu)]
    .map((m) => Number(m[1].replace(',', '.')))
    .filter((v) => v !== 1.7)
  return cited.some((v) => [...speedValues(o)].some((w) => Math.abs(v - w) <= SPEED_APART + 1e-9))
}

/**
 * Le signe cite-t-il une vitesse que o peut avoir ? Une entité dont la vitesse parcourt une plage (le Thayé de 2,75 à
 * 1,0 m/s, le Deildegast de 3,0 à 0,4, le Moroï, le Hantu) passe par toutes les vitesses qu'un autre signe peut citer :
 * « 1,53 m/s » (l'Aswang) est un palier du Thayé, « 2,5 m/s » (le Raiju) et « 1,5 ou 1,9 m/s » (les Jumeaux) des paliers
 * du Deildegast. Aucune vitesse de sa plage, 1,7 m/s comprise, ne se dit fausse pour elle (relevé le 25 novembre 2026).
 *
 * Ces quatre entités seulement (`isRange`) : chacune TIENT une vitesse de sa plage pendant toute une chasse. Le Deogen
 * (3,0 m/s de loin, 0,4 tout près) et le Revenant (3,0 puis 1,0) ne font que traverser les vitesses intermédiaires
 * pendant qu'ils ralentissent : « 1,5 ou 1,9 m/s selon la chasse » (les Jumeaux) reste faux pour eux, et leur retirer
 * toute mauvaise réponse chiffrée en m/s leur retirerait leurs propres signes de vitesse (voir signAskable).
 */
export function inSpeedRange(text: string, o: Ghost): boolean {
  const { min, max, isRange } = o.speed
  if (!isRange || max == null) return false
  const cited = [...text.matchAll(/(\d+,\d+)(?=\s*(?:m\/s|(?:ou|à|et|→|-)\s*[~≈]?\s*\d+(?:,\d+)?\s*m\/s))/gu)].map((m) => Number(m[1].replace(',', '.')))
  return cited.some((v) => v >= min - 1e-9 && v <= max + 1e-9)
}

/**
 * Une distance ou une durée que cite le signe (« à moins de 4 m », « en moins de 20 s ») est-elle aussi dans les
 * signes de o ? « A une chance d'éteindre aussitôt une lumière que tu allumes à moins de 4 m de l'entité » (le
 * Cauchemar) face à l'Onryo, dont la flamme agit « à moins de 4 m » ; « Détecte tes déplacements : 10 m accroupi… »
 * (le Kormos) face à la Dayan, dont tout se joue « à moins de 10 m » : la même mesure, et la mauvaise réponse se
 * confond avec la bonne, ou paraît à moitié vraie (relevé le 25 novembre 2026). Les pourcentages aussi : « … fait perdre
 * 15 % de santé mentale aux joueurs proches » (le Yurei) face à la Banshee, dont la cible perd 15 % en touchant
 * l'entité. Pas les vitesses (voir nearSpeed).
 *
 * Une suite de valeurs devant une seule unité se lit en entier : « Portée du crucifix +50 % : 4,5 / 6 / 7,5 m » (le
 * Démon) cite aussi « 6 m », la mesure du Raiju (« … à moins de 6 m, 8 m ou 10 m ») ; « 150–170 s » cite 150 s et
 * 170 s. Et une durée en minutes se compte en secondes : « bascule 1 min après… » (l'Obambo) est le « 60 s » du Démon
 * et de l'Esprit (relevé le 26 novembre 2026 : seule la dernière valeur d'une suite était lue, et aucune minute).
 * Une suite : des valeurs que séparent « / », un tiret ou « à » (« toutes les 1 à 2 min ») ; pas « et » ni « ou », qui
 * joignent aussi deux choses sans rapport (« 6 m au rang 2 et 7,5 m au rang 3 » ne cite pas « 2 m »).
 *
 * Les mesures de o : celles de toute sa fiche, pas de ses seuls signes posables. « Cri unique au microphone parabolique
 * (33 % de chances) » (la Banshee) face au Deogen, qui a lui aussi « 33 % de chances » de se faire entendre, mais à
 * la Spirit Box (une phrase que la copie ne pose pas) ; « … bascule 1 min après…, puis toutes les 2 min » (l'Obambo)
 * face au Thayé, qui « essaie de vieillir toutes les 1 à 2 min » (un comportement). Et une durée raccourcie « de
 * 20 % » (« Chasse lancée en état agressif : 20 % plus courte », l'Obambo) face au Démon, qui « peut rechasser 20 s
 * après une chasse (au lieu de 25 s) » : le même nombre sur le même sujet, et 20 s au lieu de 25 font justement
 * 20 % de moins (relevés le 27 novembre 2026).
 */
const MEASURE = /(?<![\d,])((?:\d+(?:,\d+)?\s*(?:\/|–|-|à)\s*)*)(\d+(?:,\d+)?)\s?(min(?:utes?)?|m|s|%)(?![\p{L}\d/])/gu
const SHORTER_BY = /(\d+)\s?%\s+plus\s+court|réduite?s?\s+de\s+(\d+)\s?%/giu
export const measuresOf = (text: string): string[] =>
  [...text.matchAll(MEASURE)].flatMap((m) =>
    [...(m[1].match(/\d+(?:,\d+)?/gu) ?? []), m[2]].map((v) => (m[3].startsWith('min') ? `${Math.round(Number(v.replace(',', '.')) * 60)} s` : `${v} ${m[3]}`)),
  )
const ownMeasures = new WeakMap<Ghost, ReadonlySet<string>>()
export function sharesMeasure(text: string, o: Ghost): boolean {
  let mine = ownMeasures.get(o)
  if (!mine) ownMeasures.set(o, (mine = new Set([...o.keyTells, ...[...o.tells, ...o.behaviors, ...o.abilities].map((t) => t.text)].flatMap(measuresOf))))
  return measuresOf(text).some((v) => mine!.has(v)) || [...text.matchAll(SHORTER_BY)].some((m) => mine!.has(`${m[1] ?? m[2]} s`))
}

/**
 * La tournure d'un signe est-elle celle de l'un des signes de o ? « Plus actif quand on parle près de lui » (le Yokai)
 * face à l'Oni, « plus actif quand plusieurs joueurs sont à proximité » : des joueurs qui parlent près de lui sont des
 * joueurs près de lui. « Vitesse fixe de 2,5 m/s près d'un appareil électronique actif » (le Raiju) face à la Dayan
 * (« À moins de 10 m de toi, pas d'accélération en ligne de vue » : dans ce rayon sa vitesse est fixe, elle aussi) et
 * au Deildegast (« Vitesse fixe pendant toute la chasse »). « Peut chasser jusqu'à
 * 80 % si l'on parle dans sa pièce » (le Yokai) face au Kormos (« Peut chasser dès 70 % si quelqu'un sprinte… »). La
 * mauvaise réponse se confond alors avec un signe de o, ou paraît à moitié vraie (relevé le 25 novembre 2026).
 *
 * La tournure, pas ses seuls mots (relevé le 26 novembre 2026) : « Lance les objets plus vite et plus loin, et
 * interagit plus souvent » (le Poltergeist) face à l'Oni et au Yokai, « plus actifs » : une entité plus active
 * interagit plus souvent, la seconde moitié de la phrase est vraie d'eux. Et « Chasse dès 75 % quand il est jeune… »
 * (le Thayé), « Chasse dès 65 % si tu bouges près d'elle… » (la Dayan) disent « chasse dès N % » sans « peut » : la
 * même tournure que « Peut chasser dès 65 % près d'un appareil électronique actif » (le Raiju).
 *
 * Trois tournures de plus (relevé le 27 novembre 2026). « Chasse à N % » : le signe de l'Obambo dit « chasse à 10 % …
 * chasse à 65 % », et recevait encore « Chasse dès 75 % quand il est jeune… ». Un état nommé : le Gallu (normal,
 * enragé, affaibli) et l'Obambo (calme, agressif) sont les deux entités à états, et s'échangeaient leurs signes
 * (« Enragé : ne perturbe pas le sel… » face à « Chasse lancée en état agressif : 20 % plus courte ») : même forme
 * « [état] : effets », et « agressif » est presque « enragé ». Une capacité qui retire de la santé mentale aux
 * joueurs proches : « Capacité : −25 % de santé à un joueur proche… » (le Djinn) face au pouvoir du Yurei.
 */
const TURNS: readonly RegExp[] = [
  /(?<!\p{L})(?:(?:plus|très)\s+acti(?:fs?|ves?)|interagi\p{L}*\s+plus\s+souvent)(?!\p{L})/iu,
  /(?<!\p{L})(?:vitesse\s+(?:devient\s+)?fixe|pas\s+d[’']accélération\s+en\s+ligne\s+de\s+vue)(?!\p{L})/iu,
  /(?<!\p{L})(?:peu(?:t|vent)\s+chasser|chasse(?:nt)?)\s+(?:à|dès|jusqu[’']à)\s+\d+\s?%/iu,
  /(?<!\p{L})(?:état\s+(?:calme|agressif|enragé|affaibli|normal)(?!\p{L})|(?:calme|agressif|enragé|affaibli)\s*[:/·])/iu,
  /santé[^.;·]*(?<!\p{L})joueurs?\s+proches?(?!\p{L})/iu,
]
const ownTurns = new WeakMap<Ghost, readonly RegExp[]>()
export function sameTurn(text: string, o: Ghost): boolean {
  let mine = ownTurns.get(o)
  if (!mine) {
    const signs = [...o.keyTells, ...o.tells.filter((t) => t.zeroEvidence).map((t) => t.text)]
    ownTurns.set(o, (mine = TURNS.filter((re) => signs.some((t) => re.test(t)))))
  }
  return mine.some((re) => re.test(text))
}

/**
 * Le signe dit-il de la ligne de vue ce qui est vrai de o ? « … et il accélère en ligne de vue » (le Moroï) est vrai de
 * toute entité qui y accélère (vingt-cinq sur trente), « Aucune accélération en ligne de vue » de celles qui n'y
 * accélèrent pas ou pas toujours. Seules les règles de forme écartaient ces phrases (relevé le 27 novembre 2026).
 */
const LOS_YES = /(?<!n[’'])(?<!\p{L})accélèr(?:e|ent)\s+(?:encore\s+)?en\s+ligne\s+de\s+vue/iu
const LOS_NO = /n[’']accélèr(?:e|ent)\s+(?:pas|jamais)(?:\s+\p{L}+)?\s+en\s+ligne\s+de\s+vue|(?:aucune|pas\s+d[’']|plus\s+d[’']|sans)\s*accélération\s+en\s+ligne\s+de\s+vue/iu
export function sameLineOfSight(text: string, o: Ghost): boolean {
  return (o.speed.los && LOS_YES.test(text)) || ((!o.speed.los || !!o.speed.losVaries) && LOS_NO.test(text))
}

/** L'énoncé d'une carte « Signe à reconnaître », et de signQuestion par défaut. */
const SIGN_PROMPT = 'Quelle entité correspond à ce signe ?'
/** Une carte « Signes clés » posée à l'envers (citation → entité) : un autre énoncé que celui des cartes « Signe à reconnaître ». */
const KEY_SIGN_PROMPT = 'À quelle entité appartient ce signe ?'

/** « Quelle entité correspond à ce signe ? » : le signe (déjà caviardé) face à trois entités qu'il ne décrit pas. */
function signQuestion(g: Ghost, quote: string, ctx: Ctx, prompt = SIGN_PROMPT): Question | null {
  if (g.id === MIMIC || !quote || names(quote, g) || needsEvidence(quote)) return null
  // « Ne touche pas au sel » ne prend pas le Gallu pour mauvaise réponse (enragé, il ne perturbe pas le sel non plus)
  const themes = themesOf(quote).filter((t) => NARROW.has(t))
  const apart = (o: Ghost) => !nearSpeed(quote, o) && !o.keyTells.some((t) => themesOf(t).some((th) => themes.includes(th)))
  const others = pickDistractors(g, quote, ctx, 3, apart)
  if (!others) return null
  return {
    id: `q:sign:${g.id}`,
    topic: 'behavior',
    ghostId: g.id,
    prompt,
    quote,
    multi: false,
    choices: shuffle(ctx.rng, [g, ...others]).map(ghostChoice),
    correct: [g.id],
    explain: `${called(g)}${NNBSP}: ${g.summary}`,
  }
}

/* ---------- « Lequel de ces signes est celui de X ? » ---------- */

/**
 * Le mot que le nom d'une entité (ou sa traduction) met en tête : « Poltergeist » fait penser aux objets qui
 * volent, « Banshee » au cri, « Ombre » à une silhouette noire, « Jumeaux » à deux, « Fantôme » à ce qui
 * disparaît, « Cauchemar » au noir, « Obake » (qui change de forme) à une transformation. Dans une question
 * sur cette entité, la bonne réponse n'est jamais la seule à le contenir : il suffirait de lire le nom.
 */
const NAME_HINTS: Readonly<Record<string, RegExp>> = {
  // « lance », « lancer », « projette » ; pas « une chasse lancée »
  poltergeist: /(?<!\p{L})(?:objets?|lan[cç](?:e|ent|er)|projet\p{L}*)(?!\p{L})/iu,
  banshee: /(?<!\p{L})(?:cris?|crie\p{L}*|chant\p{L}*)(?!\p{L})/iu,
  shade: /(?<!\p{L})(?:silhouettes?|ombres?|noire?s?)(?!\p{L})/iu,
  'the-twins': /(?<!\p{L})deux(?!\p{L})|simultan/iu,
  phantom: /dispar\p{L}*|invisib\p{L}*/iu,
  mare: /(?<!\p{L})(?:noire?s?|sombres?|obscur\p{L}*)(?!\p{L})/iu,
  obake: /(?<!\p{L})(?:formes?|apparences?|transform\p{L}*|métamorph\p{L}*)(?!\p{L})/iu,
}

/** Le texte contient-il le mot que souffle le nom de g (son nom lui-même mis à part) ? Calculé une fois par texte. */
const hintCache = new Map<string, boolean>()
export function hints(g: Ghost, t: string): boolean {
  const re = NAME_HINTS[g.id]
  if (!re) return false
  const key = `${g.id}|${t}`
  let v = hintCache.get(key)
  if (v === undefined) hintCache.set(key, (v = re.test(redact(t, g))))
  return v
}

/** La bonne réponse est-elle la seule à contenir le mot que souffle le nom de g ? */
export function hintAlone(g: Ghost, right: string, wrong: readonly string[]): boolean {
  return hints(g, right) && !wrong.some((t) => hints(g, t))
}

/**
 * Ce que doit vérifier au moins une mauvaise réponse pour que la bonne ne soit pas la seule à contenir le mot
 * que souffle le nom de g (voir matching, `need`) ; rien si la bonne ne le contient pas.
 */
export function hintNeed(g: Ghost, right: string): ((o: Option<unknown>) => boolean) | undefined {
  return hints(g, right) ? (o) => hints(g, o.label) : undefined
}

/**
 * Les grands thèmes d'un signe. Une mauvaise réponse ne touche jamais un thème des signes de l'entité
 * demandée : « Ne perturbe jamais le sel » pourrait être à moitié vrai d'une entité dont la fiche parle
 * du sel (le Gallu enragé non plus ne le perturbe pas).
 */
const THEMES = {
  sel: /\bsel\b/iu,
  encens: /encens/iu,
  crucifix: /crucifix/iu,
  disjoncteur: /disjoncteur/iu,
  lumiere: /lumi[eè]re|interrupteur|lampe|ampoule/iu,
  porte: /\bportes?\b/iu,
  flamme: /flamme|bougie|\bfeu\b/iu,
  ouija: /ouija|âge/iu,
  son: /micro|parabolique|enregistreur|\bcris?\b|\bsons?\b/iu,
  boite: /boîte à musique/iu,
  objetMaudit: /cercle|patte de singe|poupée|miroir|tarot/iu,
  photo: /photo|vidéo|caméra|film/iu,
  electronique: /électroni|appareil/iu,
  visible: /visible|invisib|clignot|apparen[tc]|transform/iu,
  objets: /objets?\b|lance|projet/iu,
  ecoute: /\bvoix\b|\bpas\b(?=\s+(?:et|manquant))|bruits?\s+de\s+pas|entend|silenci|écoute/iu,
  cachette: /cach/iu,
  evenement: /événement|brouillard|bulle/iu,
  capteur: /capteur|détecteur/iu,
  froid: /froid|buée|températur|glac/iu,
  errance: /\berre|errance|pièce favorite|de pièce|s['’]éloigne|déplacement|téléport|abords/iu,
  sante: /santé/iu,
  vitesse: /m\/s|vitesse|accél|ralenti|rapide|\blente?\b|fonce/iu,
  seuil: /seuil|chass\p{L}*\s+(?:dès|à|selon)|\d+\s*%/iu,
  cible: /\bcibles?\b|poursui|multijoueur|joueurs?\s+(?:proches?|pris)/iu,
  activite: /\bactif\b|\bactive\b|activité|interagi|interaction/iu,
} satisfies Record<string, RegExp>
export type Theme = keyof typeof THEMES
export const themesOf = (text: string) => (Object.keys(THEMES) as Theme[]).filter((k) => THEMES[k].test(text))
/**
 * Les thèmes précis (un objet, un geste du joueur) : un signe sur le sel ne prend pas pour mauvaise réponse
 * une entité dont un signe clé parle aussi du sel. La vitesse, le seuil et la santé, trop larges, sont
 * déjà départagés par les valeurs citées (fitsToo).
 */
export const NARROW: ReadonlySet<Theme> = new Set<Theme>([
  'sel', 'encens', 'crucifix', 'disjoncteur', 'lumiere', 'porte', 'flamme', 'ouija', 'son', 'boite', 'objetMaudit',
  'photo', 'electronique', 'visible', 'objets', 'ecoute', 'cachette', 'evenement', 'capteur', 'froid', 'errance',
])

/** Ce que laisse le caviardage d'un nom (voir redactGhostName). */
export const REDACTED = /(?<!\p{L})(?:cette|ces) entités?(?!\p{L})/iu

/** Ce qui parle du sexe de l'entité (« Toujours féminine ») : vrai de plusieurs entités, jamais une mauvaise réponse. */
export const GENDER_TALK = /f[ée]minin|masculin|\bsexe\b|prénom/iu
/** Les signes qui ne parlent que de vitesse ou de seuil : ils ont déjà leur carte, on préfère un comportement. */
export const SPEED_OR_SANITY = /m\/s|\bvitesse\b|\bseuil\b|ligne de vue|chass\p{L}*\s+(?:dès|à)\s*\d/iu

/** Un signe clé gardé pour la révision : sans preuve, ni liste de preuves. */
export const plainSign = (t: string) => !isEvidenceList(t) && !needsEvidence(t) && !mentionsEvidence(t)
/** Un signe qui se lit seulement à la suite d'un autre (« Chasse suivante : il fonce droit sur ce joueur »). */
export const NEEDS_CONTEXT = /^Chasse suivante\b|\bce joueur\b|^Reprend(?!\p{L})|(?<!\p{L})est la suivante(?!\p{L})/u

export interface Sign {
  text: string
  ghost: Ghost
  themes: Theme[]
}
/**
 * D'où viennent les signes : `key`, les signes clés (des notes brèves : « Ne perturbe jamais le sel ») ;
 * `tell`, les signes « 0 preuve » rédigés en phrases (« Le sel… ne ralentit pas l'entité pendant une chasse. »),
 * ceux des cartes « Signe à reconnaître ». Les quatre réponses d'une question viennent de la même source :
 * une phrase rédigée parmi trois notes brèves se remarquerait.
 */
export type SignStyle = 'key' | 'tell'

/**
 * Un signe qui, lu hors de sa fiche, est vrai de toutes les entités : « Comme toutes les entités, ne peut pas allumer
 * de source de feu » (une rédaction que les fiches n'ont plus : celle de l'Onryo dit aujourd'hui « Ne peut pas allumer
 * les sources de feu », voir HALF_TRUE_OF_MANY) ; « Détecteurs de mouvement et sel ne réagissent qu'à sa position réelle » (les Jumeaux : leur
 * seconde interaction, lointaine, ne déclenche rien ; mais chez toute entité, détecteurs et sel ne réagissent que là où
 * elle se trouve). Il reste un signe de sa fiche, jamais une mauvaise réponse ni une phrase « fausse » pour une autre.
 */
export const TRUE_OF_ALL = /comme toutes les entités|qu[’']à (?:sa|leur) position réelle/iu
/**
 * Des signes à moitié vrais de trop d'entités pour servir de mauvaise réponse dans la copie sur une seule entité (voir
 * signVersions, `strict`) : « Détecte la voix et les appareils électroniques à portée normale, et repère en plus… »
 * (le Kormos : sa première moitié est vraie de toute entité) et les signes qui disent une valeur standard, « Vitesse
 * (1,7 m/s) et seuil (50 %) standard… » (le Goryo), « Vitesse et seuil de chasse standards » (le Myling) : le seuil de
 * 50 % est celui de vingt entités, dont le Moroï, le Revenant et le Deildegast, à qui on les présentait comme faux
 * (relevé le 25 novembre 2026). Et « Ne peut pas allumer les sources de feu » (l'Onryo) : lu « source de feu =
 * flamme », c'est vrai de toute entité (aucune ne rallume une flamme de l'équipement) ; la fiche ne dit pas ce qui
 * les distingue.
 *
 * (Le signe du Kormos en a fait partie du 27 novembre au 2 décembre 2026 : « Immobile et silencieux, il ne te détecte
 * pas » se lisait « caché, sans bouger ni parler », ce qui est vrai de toute entité. La fiche dit désormais « Même en
 * pleine vue, il ne te détecte pas si tu restes immobile et silencieux » : faux de toute autre entité, il se propose
 * de nouveau.)
 */
export const HALF_TRUE_OF_MANY = /à portée normale|vitesse[^.:;]*seuil[^.:;]*standards?(?!\p{L})|sources? de feu/iu
const signCache = new WeakMap<readonly Ghost[], Map<SignStyle, Sign[]>>()

/** Les signes de toutes les entités qui peuvent servir de mauvaise réponse (jamais ceux du Mimic). */
export function distractorSigns(all: readonly Ghost[], style: SignStyle = 'key'): Sign[] {
  let byStyle = signCache.get(all)
  if (!byStyle) signCache.set(all, (byStyle = new Map()))
  const cached = byStyle.get(style)
  if (cached) return cached
  const out: Sign[] = []
  for (const g of all) {
    if (g.id === MIMIC) continue
    // les signes « 0 preuve » seulement, propres à l'entité (pas « Comme toutes les entités, ne peut pas allumer
    // de source de feu », vrai de toutes) ; caviardée de son propre nom (« cette entité »), une phrase parlerait
    // d'une entité sans la nommer
    const texts =
      style === 'key'
        ? g.keyTells
        : g.tells
            .filter((t) => t.zeroEvidence)
            .map((t) => redact(withoutEvidenceAsides(t.text), g))
            .filter((t) => !REDACTED.test(t))
    for (const text of texts) {
      if (!plainSign(text) || GENDER_TALK.test(text) || NEEDS_CONTEXT.test(text) || TRUE_OF_ALL.test(text) || text.length > (style === 'key' ? 170 : 200)) continue
      // « ce n'est pas un Esprit », « deux en moins de 80 s : Myling » : un nom souffle de qui parle le signe
      if (all.some((o) => names(text, o))) continue
      out.push({ text, ghost: g, themes: themesOf(text) })
    }
  }
  byStyle.set(style, out)
  return out
}

/** Les morceaux d'un signe (« Seuil de chasse 40 % · plus visible que la normale ») : chacun doit être faux pour l'entité. */
const clauses = (text: string) =>
  text
    .split(/\s+[·:;]\s+|\s*\(|\)\s*|,\s+(?=\p{Ll})/u)
    .map((c) => c.trim())
    .filter((c) => c.length >= 12)

/** Le signe d'une autre entité pourrait-il aussi décrire x (en tout ou en partie) ? */
export function signFits(text: string, x: Ghost, all: readonly Ghost[]): boolean {
  if (numbersFit(text, x) || huntsAlready(text, x) || fitsToo(text, all, true)(x) || restatedBy(text, x, all)) return true
  return clauses(text).some((c) => c !== text && (numbersFit(c, x) || fitsToo(c, all, true)(x) || restatedBy(c, x, all)))
}

/**
 * « Lequel de ces signes est celui de X ? » : un signe clé de X (un comportement de préférence, la vitesse
 * et le seuil ayant leur carte) face à des signes clés d'autres entités, faux pour X. Une mauvaise réponse
 * ne touche aucun thème des signes de X, ne colle pas à sa fiche, ne nomme personne, et son pronom ne
 * l'écarte pas d'emblée. Les quatre signes ont la même forme (longueur, « · », parenthèses, chiffres) : au
 * besoin, un signe perd ses apartés ou sa seconde partie. `one` : ce signe clé seulement (son rang dans la fiche).
 * `strict` : les garde-fous de la copie sur une seule entité (voir signVersions et oddOneOut).
 */
export function signOfGhost(x: Ghost, ctx: Ctx, only?: { text: string; k: string }, one?: number, strict = false): Question | null {
  if (x.id === MIMIC) return null
  const all = ctx.allGhosts
  // `only` : le signe d'une carte « Signe à reconnaître », posé à l'envers ; caviardé (« cette entité »), il
  // serait la seule réponse à parler d'une entité sans la nommer
  const own = only ? [only.text].filter((t) => plainSign(t) && !REDACTED.test(t)) : x.keyTells.filter(plainSign)
  // « Toujours féminine » soufflerait « la Banshee » : le genre ne sert jamais de bonne réponse non plus
  const mine = own
    .filter((t) => !names(t, x) && !GENDER_TALK.test(t) && !NEEDS_CONTEXT.test(t) && t.length <= 200)
    .map((t) => ({ t, k: only ? only.k : String(x.keyTells.indexOf(t)) }))
  const behaviour = only ? mine : mine.filter(({ t }) => !SPEED_OR_SANITY.test(t))
  const pool = one != null ? mine.filter(({ k }) => k === String(one)) : behaviour.length ? behaviour : mine
  if (!pool.length) return null
  const clash = (t: string) => pronounClash(t, x)
  const partners = new Set(x.confusions.map((c) => c.with))
  // une mauvaise réponse par entité et par thème, d'abord parmi celles qu'on confond avec X ; pour le signe
  // d'une carte « Signe à reconnaître » (une phrase), des phrases rédigées comme lui
  const ranked = shuffle(ctx.rng, signVersions(x, all, only ? 'tell' : 'key', strict)).sort((a, b) => Number(partners.has(b.value.ghost.id)) - Number(partners.has(a.value.ghost.id)))
  const apart = (chosen: readonly Option<Sign>[]) =>
    distinctGhostsOf(chosen.map((o) => o.value.ghost)) && new Set(chosen.map((o) => o.value.themes.join() || o.value.text)).size === chosen.length
  const signs = shuffle(ctx.rng, pool)
  // un seul signe possible (`only`) : sans autre signe à essayer, la bonne réponse finirait trop souvent la plus longue
  const order = only ? longestByChance(ctx.rng) : undefined
  return byRank(ctx.rng, (ranks) => {
    for (const { t, k } of signs) {
      // le signe entier, sinon une version plus courte, pour qu'il ait la forme des mauvaises réponses
      for (const right of [t, ...shortened(t)]) {
        const options = clash(right) ? ranked : ranked.filter((o) => !clash(o.label))
        if (hintAlone(x, right, options.map((o) => o.label))) continue
        const fits = (chosen: readonly Option<Sign>[]) => {
          const labels = chosen.map((o) => o.label)
          return apart(chosen) && !twinOf(right, labels) && !hintAlone(x, right, labels) && !(strict && oddOneOut(right, labels))
        }
        const wrong = matching(ctx.rng, right, options, 3, fits, ranks, true, hintNeed(x, right))
        if (!wrong) continue
        return {
          id: `q:sign-of:${x.id}:${k}`,
          topic: 'behavior',
          ghostId: x.id,
          prompt: `Lequel de ces signes est celui ${de(x.name)}${NNBSP}?`,
          multi: false,
          choices: shuffle(ctx.rng, [{ id: x.id, label: right }, ...wrong.map((o) => ({ id: o.value.ghost.id, label: o.label }))]),
          correct: [x.id],
          explain: `${x.name}${NNBSP}: ${x.summary}`,
        }
      }
    }
    return null
  }, 3, order)
}

/**
 * Le signe peut-il se poser en « Lequel de ces signes est celui de X ? » ? Sans tirage : faux quand aucune de ses
 * versions (entière, plus courte) n'a de quoi s'entourer. Une marque que porte la bonne réponse (« m/s », un chiffre,
 * une parenthèse…) doit se retrouver sur une mauvaise réponse au moins (voir balancedMarks) ; de même « jamais »
 * (voir oddOneOut) et le mot que souffle le nom de X (voir hintAlone).
 *
 * Le Deildegast, dont la vitesse parcourt 0,4 à 3,0 m/s, n'a aucune mauvaise réponse qui cite une vitesse (voir
 * inSpeedRange) : ses signes clés chiffrés en m/s ne se composaient donc jamais, et chacun coûtait huit essais perdus
 * par composition (mesuré le 26 novembre 2026 : sa copie mettait six à neuf fois le temps des autres). Leurs faits
 * se demandent par ses questions rédigées. Condition nécessaire seulement : un signe qui la passe peut encore ne pas
 * se composer à un tirage donné (voir MISSES, solo.ts).
 */
export function signAskable(x: Ghost, all: readonly Ghost[], text: string, style: SignStyle = 'key', strict = false): boolean {
  if (x.id === MIMIC || !plainSign(text) || names(text, x) || GENDER_TALK.test(text) || NEEDS_CONTEXT.test(text) || text.length > 200) return false
  if (style === 'tell' && REDACTED.test(text)) return false
  const options = signVersions(x, all, style, strict)
  return [text, ...shortened(text)].some((right) => {
    const r = shapeOf(right)
    const usable = options.filter((o) => {
      const s = shapeOf(o.label)
      return o.label !== right && s.unit === r.unit && closeLengths(Math.min(r.len, s.len), Math.max(r.len, s.len))
    })
    if (new Set(usable.map((o) => o.value.ghost.id)).size < 3) return false
    if (!r.unit) for (let i = 0; i < MARKS.length; i++) if (r.marks & (1 << i) && !usable.some((o) => shapeOf(o.label).marks & (1 << i))) return false
    if (strict && NEVER.test(right) && !usable.some((o) => NEVER.test(o.label))) return false
    return !hints(x, right) || usable.some((o) => hints(x, o.label))
  })
}

/** Les trois premiers mots d'une réponse (« plus actif quand »). Calculés une fois par libellé. */
const openings = new Map<string, string>()
function opening(s: string): string {
  let v = openings.get(s)
  if (v === undefined) {
    v = s
      .toLocaleLowerCase('fr')
      .split(/[^\p{L}\d’']+/u)
      .filter(Boolean)
      .slice(0, 3)
      .join(' ')
    openings.set(s, v)
  }
  return v
}

/**
 * Une seule mauvaise réponse commence comme la bonne (« Plus actif quand plusieurs joueurs sont à proximité »
 * face à « Plus actif quand on parle près de lui ») : la paire jumelle contient toujours la réponse, c'est
 * pile ou face. Permis seulement si deux autres mauvaises réponses forment, elles aussi, une paire jumelle.
 */
export function twinOf(right: string, wrong: readonly string[]): boolean {
  const r = opening(right)
  const starts = wrong.map(opening)
  if (starts.filter((s) => s === r).length !== 1) return false
  return !starts.some((s, i) => s !== r && starts.indexOf(s) !== i)
}

/**
 * Une réponse se remarque-t-elle à un détail que les marques (voir MARKS) ne guettent pas ? La seule à dire
 * « jamais », ou la seule à ne pas le dire (« Ne coupe jamais… », « N'allume jamais… », « … jamais progressive » face à
 * « Plus actif quand on parle près de lui ») ; ou trois mauvaises réponses qui commencent par le même mot (« En
 * chasse, … », « En pleine chasse, … ») quand la bonne commence autrement (relevé le 25 novembre 2026). « jamais »
 * n'est pas une marque : le résumé du seuil de l'Ombre (« 35 % · jamais dans la même pièce qu'un joueur ») serait
 * alors le seul des résumés à la porter.
 */
const NEVER = /(?<!\p{L})jamais(?!\p{L})/iu
const firstWord = (t: string) => t.toLocaleLowerCase('fr').match(/\p{L}+/u)?.[0] ?? ''
export function oddOneOut(right: string, wrong: readonly string[]): boolean {
  const never = [right, ...wrong].filter((l) => NEVER.test(l)).length
  if (never === 1 || never === wrong.length) return true
  return wrong.length > 1 && new Set(wrong.map(firstWord)).size === 1 && firstWord(wrong[0]) !== firstWord(right)
}

const apartCache = new WeakMap<Ghost, Map<boolean, (text: string, themes?: readonly Theme[]) => boolean>>()

/**
 * Une phrase d'une autre fiche reste-t-elle à l'écart des thèmes précis des signes de x (signes clés et signes
 * « 0 preuve ») ? « Plus visible que les autres pendant les chasses » (l'Oni) serait vrai du Deogen, dont un signe clé
 * dit la même chose avec d'autres mots : dès qu'une phrase touche un objet ou un geste dont parle la fiche de x, elle
 * n'est jamais présentée comme fausse pour lui, ni comme l'excluant. Les thèmes précis seulement : la vitesse, le
 * seuil et la santé sont départagés par les valeurs citées (signFits) ; sinon un signe chiffré de x ne croiserait
 * jamais une mauvaise réponse chiffrée.
 *
 * Le thème que souffle le nom de x (les objets du Poltergeist) fait exception pour les mauvaises réponses : un signe
 * d'une autre entité qui en parle reste possible s'il est faux pour x (le Deildegast ralentit selon les objets
 * utilisés), sinon la bonne réponse serait la seule à en parler. `strict` : sans cette exception (ce qui exclut x).
 */
export function apartFrom(x: Ghost, strict = false): (text: string, themes?: readonly Theme[]) => boolean {
  let byMode = apartCache.get(x)
  if (!byMode) apartCache.set(x, (byMode = new Map()))
  let apart = byMode.get(strict)
  if (!apart) {
    const mine = [...x.keyTells.filter(plainSign), ...x.tells.filter((t) => t.zeroEvidence).map((t) => t.text)]
    const taken = new Set(themesOf(mine.join(' ')).filter((t) => NARROW.has(t)))
    const hint = strict ? undefined : NAME_HINTS[x.id]
    const hinted = new Set(hint ? mine.flatMap((t) => [...t.matchAll(new RegExp(hint.source, 'giu'))].flatMap((m) => themesOf(m[0]))) : [])
    apart = (text, themes = themesOf(text)) => !themes.some((i) => taken.has(i) && !(hinted.has(i) && hint!.test(text)))
    byMode.set(strict, apart)
  }
  return apart
}

const signVersionCache = new WeakMap<readonly Ghost[], Map<string, Option<Sign>[]>>()
/**
 * Combien de listes strictes ont été calculées (une par entité et par style, à la demande) : la copie sur une entité
 * ne calcule que les siennes, ce que le verrou de solo.test.ts vérifie sur un module fraîchement chargé.
 */
export const strictSignLists = { built: 0 }

/**
 * Les signes d'autres entités (signes clés, ou phrases « 0 preuve » : voir SignStyle) qui peuvent servir de
 * mauvaise réponse pour X, avec leurs versions plus courtes : aucun ne touche un thème des signes de X, ni
 * ne lui convient, même en partie.
 */
export function signVersions(x: Ghost, all: readonly Ghost[], style: SignStyle = 'key', strict = false): Option<Sign>[] {
  let byGhost = signVersionCache.get(all)
  if (!byGhost) signVersionCache.set(all, (byGhost = new Map()))
  const cached = byGhost.get(`${style}|${strict}|${x.id}`)
  if (cached) return cached
  if (strict) strictSignLists.built++
  const free = apartFrom(x)
  // « 1,5 ou 1,9 m/s » (les Jumeaux) face à l'Aswang, à 1,53 m/s : trop près pour être dit faux
  const out = distractorSigns(all, style)
    .filter((s) => s.ghost.id !== x.id && free(s.text, s.themes) && !signFits(s.text, x, all) && !nearSpeed(s.text, x))
    // la copie sur une seule entité (`strict`) : ni mesure de la fiche de X, ni tournure de l'un de ses signes, ni vitesse
    // de sa plage, ni ligne de vue dite comme la sienne, ni signe à moitié vrai de trop d'entités (relevés les 25 et
    // 27 novembre 2026 ; la révision garde ses réponses)
    .filter((s) => !strict || (!sharesMeasure(s.text, x) && !sameTurn(s.text, x) && !inSpeedRange(s.text, x) && !sameLineOfSight(s.text, x) && !HALF_TRUE_OF_MANY.test(s.text)))
    .flatMap((s) => [s.text, ...shortened(s.text).filter((v) => keepsSense(s.text, v) && !signFits(v, x, all))].map((label) => ({ value: s, label })))
  byGhost.set(`${style}|${strict}|${x.id}`, out)
  return out
}

/* ---------- tests sans preuve ---------- */

/** Le test sans preuve d'une carte « test ». */
function testOf(card: Card, g: Ghost): { text: string; k: number } | undefined {
  const k = Number(card.id.split(':').pop())
  return zeroTests(g).find((x) => x.k === k)
}

/**
 * « Ce test confirme quelle entité ? » : le test de la carte, cité, face à trois entités qui ont elles aussi
 * des tests (d'abord celles qu'on confond avec g, et une ou deux de la séance de révision, voir withOffer).
 * Null s'il ne peut pas se citer tel quel : la carte se pose alors « Quel test confirme X ? » (whichTest).
 */
function testQuote(card: Card, g: Ghost, ctx: Ctx): Question | null {
  const t = testOf(card, g)
  if (!t) return null
  const k = t.k
  const quote = quoteFor(t.text, g)
  if (quote) {
    const gender = sameGender(quote, g)
    // une entité nommée dans le test (« plus tôt qu'un Démon ») s'écarte d'un coup d'œil
    const pool = ctx.allGhosts.filter((o) => o.id !== g.id && o.id !== MIMIC && zeroTests(o).length > 0 && !names(t.text, o) && gender(o))
    const wrong = pool.length >= 3 ? withOffer(ctx, g, pool, 3, (rest, n) => sample(ctx.rng, plausible(g, rest, ctx.rng).slice(0, n + 3), n)) : null
    if (wrong) {
      return {
        id: `q:test:${g.id}:${k}`,
        topic: 'zero',
        ghostId: g.id,
        prompt: 'Ce test confirme quelle entité ?',
        quote,
        multi: false,
        choices: shuffle(ctx.rng, [g, ...wrong]).map(ghostChoice),
        correct: [g.id],
        explain: testExplain(g, t.text),
      }
    }
  }
  return null
}

/** Les tests de chaque entité, cités (caviardés de son nom), avec ou sans leurs apartés : calculés une fois. */
/** La conclusion d'un test caviardé (« …, c'est cette entité ») : ce qui la précède est sa mise en place et sa condition. */
const TEST_CONCLUSION = /c[’']est (?:cette|ces) entités?|ce sont (?:cette|ces) entités?/iu

/**
 * Un test sans ses commentaires : les apartés qui suivent sa conclusion (« … c'est cette entité (c'est ce que
 * fait…) »), et ceux qui nomment une autre entité (« (le plus tôt qu'un Démon pourrait chasser) »). Les autres
 * apartés d'avant la conclusion font partie du test : « (disjoncteur allumé) », « (sans objet maudit) », « (hors
 * équipement) » sont des conditions ; sans elles, le test enseigné serait incomplet.
 */
export function withoutGlosses(test: string, all: readonly Ghost[]): string {
  const at = test.search(TEST_CONCLUSION)
  const head = (at < 0 ? test : test.slice(0, at)).replace(/\s*\([^()]*\)/gu, (aside) => (namesAny(aside, all) ? '' : aside))
  return at < 0 ? head.trim() : `${head}${withoutAsides(test.slice(at))}`
}

const testLabels = perList((all) => {
  const out = new Map<string, string[]>()
  for (const o of all) {
    out.set(
      o.id,
      // un test peut nommer une autre entité (« plus tôt qu'un Démon ») : la bonne réponse aussi, nommer
      // quelqu'un ne la désigne donc pas (voir namingBalanced) ; jamais la sienne (quoteFor)
      zeroTests(o)
        .map((z) => quoteFor(z.text, o))
        .filter((q): q is string => !!q)
        .flatMap((q) => [q, withoutGlosses(q, all)].filter((v) => keepsSense(q, v))),
    )
  }
  return out
})

/**
 * Un test (déjà caviardé) sans ce qui, après sa conclusion (« … c'est cette entité »), nomme une autre entité :
 * la mise en garde qui suit (« Méfie-toi de l'électronique allumée, pour ne pas confondre avec l'accélération
 * du Raiju. ») ou la comparaison qui la prolonge (« c'est cette entité : l'entité est alors bien plus rapide
 * qu'un Djinn… »). Null si un nom vient avant la conclusion : le test lui-même en dépend.
 */
export function withoutNamingTail(text: string, all: readonly Ghost[]): string | null {
  const sentences = text.split(SENTENCES)
  const end = sentences.findIndex((x) => /c[’']est (?:cette|ces) entités?|ce sont (?:cette|ces) entités?/iu.test(x))
  if (end < 0 || sentences.slice(0, end).some((x) => namesAny(x, all))) return null
  let last = sentences[end]
  if (namesAny(last, all)) {
    const head = last.split(/\s+:\s+/u)[0]
    if (head === last || namesAny(head, all)) return null
    last = endSentence(head)
  }
  const out = [...sentences.slice(0, end), last, ...sentences.slice(end + 1).filter((x) => !namesAny(x, all))].join(' ')
  return keepsSense(text, out) ? out : null
}

/** Les entités, celles qu'on confond avec g d'abord. */
function plausible(g: Ghost, pool: readonly Ghost[], rng: Rng): Ghost[] {
  const partners = new Set(g.confusions.map((c) => c.with))
  return shuffle(rng, pool).sort((a, b) => Number(partners.has(b.id)) - Number(partners.has(a.id)))
}

/**
 * Aucune marque ne distingue une seule réponse : ni la seule qui nomme une entité (« plus tôt qu'un Démon »),
 * ni la seule qui n'en nomme pas.
 */
export function namingBalanced(labels: readonly string[], all: readonly Ghost[]): boolean {
  const k = labels.filter((l) => namesAny(l, all)).length
  return k !== 1 && k !== labels.length - 1
}

/**
 * « Quel test confirme X sans preuve ? » : le test t de X face aux tests d'autres entités, chacun caviardé de
 * son propre nom (« c'est cette entité »), de même forme que le bon. Un test ne se coupe pas (sa condition et
 * sa conclusion vont ensemble), il perd au plus ses commentaires entre parenthèses (voir withoutGlosses), et
 * jamais les nombres qu'ils portaient. Un test
 * peut nommer une autre entité, bon ou mauvais, jamais X ; ni la seule réponse qui nomme quelqu'un, ni la
 * seule qui contient le mot que souffle le nom de X (« objets » pour le Poltergeist) n'est d'office la bonne.
 * Deux tests de X dans une même série n'ont pas le même énoncé.
 */
export function whichTest(g: Ghost, t: { text: string; k: number }, ctx: Ctx, cardId?: string, nameless = false): Question | null {
  const k = t.k
  const all = ctx.allGhosts
  const full = redact(withoutEvidenceAsides(t.text), g)
  if (names(full, g)) return null
  const labels = testLabels(all)
  // `nameless` (une carte de révision) : aucune réponse ne nomme une entité, ni la bonne ni les mauvaises ; un
  // test qui en nomme une dans sa mise en garde finale (« … avec l'accélération du Raiju ») se cite sans elle
  const usable = (label: string) => !names(label, g) && !(nameless && namesAny(label, all))
  const unnamedOf = (label: string) => (nameless && namesAny(label, all) ? (withoutNamingTail(label, all) ?? label) : label)
  const pool = plausible(
    g,
    all.filter((o) => o.id !== g.id && o.id !== MIMIC),
    ctx.rng,
  ).flatMap((o) => distinctBy((labels.get(o.id) ?? []).map(unnamedOf).filter(usable), (l) => l).map((label) => ({ value: o, label })))
  // la version sans les apartés de sa conclusion d'abord quand ils nomment une autre entité : la bonne réponse n'a
  // pas à en nommer ; ses conditions entre parenthèses (« (disjoncteur allumé) ») restent, elles font partie du test
  const bare = withoutGlosses(full, all)
  const versions = distinctBy(
    (namesAny(full, all) && !namesAny(bare, all) ? [bare, full] : [full, bare]).map(unnamedOf),
    (s) => s,
  ).filter((v) => !nameless || !namesAny(v, all))
  const position = zeroTests(g).findIndex((x) => x.k === k)
  const that = /^Les\s/u.test(g.name) ? `que ce sont ${le(g.name)}` : `que c’est ${le(g.name)}`
  // les mauvaises réponses longues manquent (sans nom d'entité sur une carte ; et partout depuis que les tests
  // déduits, souvent longs, ont quitté les fiches) : essayée en dernier recours, « la bonne est la plus longue »
  // passerait le plus souvent pour un test long, et la plus longue serait trop souvent la bonne
  const order = longestByChance(ctx.rng)
  return byRank(ctx.rng, (ranks) => {
    for (const right of versions) {
      if (hintAlone(g, right, pool.map((o) => o.label))) continue
      const fits = (chosen: readonly Option<Ghost>[]) =>
        distinctGhosts(chosen) && namingBalanced([right, ...chosen.map((o) => o.label)], all) && !hintAlone(g, right, chosen.map((o) => o.label))
      const wrong = matching(ctx.rng, right, pool, 3, fits, ranks, true, hintNeed(g, right))
      if (!wrong) continue
      return {
        id: `q:test-of:${g.id}:${k}`,
        topic: 'zero',
        ghostId: g.id,
        prompt: position % 2 ? `Sans preuve, comment t’assurer ${that}${NNBSP}?` : `Quel test confirme ${le(g.name)} sans preuve${NNBSP}?`,
        multi: false,
        choices: shuffle(ctx.rng, [{ id: g.id, label: right }, ...wrong.map((o) => ({ id: o.value.id, label: o.label }))]),
        correct: [g.id],
        explain: testExplain(g, t.text),
        ...(cardId ? { cardId } : {}),
      }
    }
    return null
  }, 3, order)
}

/* ---------- les cartes écrites : mécaniques et notes ---------- */

/** 2 à 4 réponses distinctes et non vides, la bonne au rang `answer` : sinon, pas de QCM. */
function authoredChoices(labels: readonly unknown[] | undefined, answer: unknown): string[] | null {
  if (!Array.isArray(labels) || typeof answer !== 'number' || !Number.isInteger(answer)) return null
  const out = labels.map((l) => (typeof l === 'string' ? l.trim() : ''))
  if (out.length < 2 || out.length > 4 || answer < 0 || answer >= out.length || out.some((l) => !l)) return null
  if (new Set(out.map((l) => l.toLocaleLowerCase('fr'))).size !== out.length) return null
  return out
}

function factOfCard(card: Card, ctx: CardQuizContext, rng: Rng): Question | null {
  const id = card.id.replace(/^m:/u, '')
  const f = ctx.mechanics.topics.flatMap((t) => t.facts).find((x) => x.id === id)
  const labels = f ? authoredChoices(f.choices, f.answer) : null
  if (!f || !labels) return null
  return {
    id: `q:fact:${f.id}`,
    topic: 'mechanics',
    prompt: f.q,
    multi: false,
    choices: shuffle(
      rng,
      labels.map((label, i) => ({ id: String(i), label })),
    ),
    correct: [String(f.answer)],
    explain: f.a,
    cardId: card.id,
  }
}

/** Une note devient un QCM avec sa question, sa réponse et au moins une mauvaise réponse (écrites telles quelles). */
function noteOfCard(card: Card, ctx: CardQuizContext, rng: Rng): Question | null {
  const note = ctx.notes?.find((n) => `n:${n.id}` === card.id)
  const question = note?.question?.trim()
  const answer = note?.answer?.trim()
  if (!note || !question || !answer) return null
  const seen = new Set([answer.toLocaleLowerCase('fr')])
  const wrong = (note.wrong ?? [])
    .map((w) => (typeof w === 'string' ? w.trim() : ''))
    .filter((w) => {
      const key = w.toLocaleLowerCase('fr')
      if (!w || seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, 3)
  if (!wrong.length) return null
  return {
    id: `q:note:${note.id}`,
    topic: 'expert',
    ghostId: note.ghostId ?? undefined,
    prompt: question,
    multi: false,
    choices: shuffle(rng, [answer, ...wrong].map((label, i) => ({ id: String(i), label }))),
    correct: ['0'],
    explain: card.back,
    cardId: card.id,
  }
}

/** Une façon de poser une carte ; `form` : celles qui ont le même énoncé (à l'endroit, à l'envers…) le partagent. */
interface CardForm {
  form: string
  make: () => Question | null
}

/**
 * Les façons de poser une carte d'entité, de la préférée à la dernière : un nombre (« 70 % »), sinon des
 * résumés de même forme, sinon des noms d'entités pour un seuil ou une vitesse ; un signe de l'entité nommée,
 * sinon l'entité d'un signe, pour ses signes clés ; la citation, sinon le test de l'entité nommée, pour un
 * test. Un signe à reconnaître se pose d'abord par sa citation, et à l'envers (l'entité nommée, son signe
 * parmi d'autres) quand il revient.
 */
function cardForms(card: Card, g: Ghost, opts: Ctx): CardForm[] {
  const gen = (form: string, f: Gen): CardForm => ({ form, make: () => f(g, opts) })
  // l'ordre des signes clés se tire pour chaque carte, quelle que soit sa sorte : les tirages suivants en dépendent
  const keySigns = shuffle(opts.rng, g.keyTells.filter(plainSign))
  switch (card.kind) {
    case 'sanity':
      return [gen('number', sanityOfGhost), gen('summary', sanitySummary), gen('profile', sanityProfile), gen('standard', sanityStandard)]
    case 'speed':
      return [gen('number', speedOfGhost), gen('summary', speedSummary), gen('profile', speedProfile), gen('standard', speedStandard)]
    case 'test': {
      const t = testOf(card, g)
      return [
        { form: 'quote', make: () => testQuote(card, g, opts) },
        { form: 'named', make: () => (t ? whichTest(g, t, opts, undefined, true) : null) },
      ]
    }
    case 'reverse': {
      const quote = card.quote ?? ''
      const k = card.id.split(':').pop() ?? ''
      return [
        { form: 'quote', make: () => signQuestion(g, quote, opts) },
        { form: 'named', make: () => signOfGhost(g, opts, { text: quote, k: `rev${k}` }) },
      ]
    }
    case 'tells':
      return [
        { form: 'named', make: () => signOfGhost(g, opts) },
        // cité seul, un signe clé ne dit ni le genre (« Toujours féminine » : la seule entité au féminin), ni
        // « ce n'est pas un Esprit » (caviardé : « ce n'est pas cette entité »), ni ne renvoie à un signe d'avant
        ...keySigns
          .filter((t) => !GENDER_TALK.test(t) && !NEEDS_CONTEXT.test(t) && !namesAny(t, opts.allGhosts))
          .map((t) => ({ form: 'quote', make: () => signQuestion(g, redact(t, g), opts, KEY_SIGN_PROMPT) })),
        { form: 'quote', make: () => withPrompt(whichGhostTell(g, opts), KEY_SIGN_PROMPT) },
      ]
    default:
      return []
  }
}

const withPrompt = (q: Question | null, prompt: string): Question | null => (q ? { ...q, prompt } : null)

/** La première question qu'arrivent à composer ces façons de poser la carte (et sa façon), ou null. */
function firstForm(forms: readonly CardForm[]): { q: Question; form: string } | null {
  for (const f of forms) {
    const q = f.make()
    if (q) return { q, form: f.form }
  }
  return null
}

/**
 * La seconde façon d'abord (1) ou la première (0), dès le premier passage : une carte de test sur deux,
 * selon l'entité et le rang du test (« Quel test confirme X ? » plutôt que « Ce test confirme quelle
 * entité ? »), pour que la première séance (un signe et un test par entité) ne lise pas que deux énoncés.
 * Les signes clés se posent d'abord l'entité nommée, et un signe à reconnaître d'abord par sa citation : les
 * deux sortes ne se posent pas pareil. Un seuil ou une vitesse se pose d'abord de la première façon.
 */
function startsOther(card: Card, g: Ghost, all: readonly Ghost[]): number {
  if (card.kind !== 'test') return 0
  const k = Number(card.id.split(':').pop())
  return (Math.max(0, all.indexOf(g)) + (Number.isInteger(k) ? k : 0)) % 2
}

/** Ce qu'on lit d'une question avant les choix : son énoncé et sa citation. */
export const screenOf = (q: Question) => `${q.prompt}|${q.quote ?? ''}`
const orderOf = (q: Question) => q.choices.map((c) => c.label).join('|')
/** Les mêmes choix dans le même ordre que `before` : décalés d'une place. */
const reordered = (q: Question, before: Question | null): Question =>
  before && screenOf(before) === screenOf(q) && orderOf(before) === orderOf(q) ? { ...q, choices: [...q.choices.slice(1), q.choices[0]] } : q

/** Les questions des cartes d'entités déjà composées (une carte qui revient relit la fois d'avant sans la recomposer). */
const cardCache = new WeakMap<readonly Ghost[], WeakMap<Mechanics, Map<string, { q: Question; form: string } | null>>>()
const CARD_CACHE_MAX = 600
function cachedCard(ctx: CardQuizContext, key: string, make: () => { q: Question; form: string } | null) {
  let byMech = cardCache.get(ctx.allGhosts)
  if (!byMech) cardCache.set(ctx.allGhosts, (byMech = new WeakMap()))
  let map = byMech.get(ctx.mechanics)
  if (!map) byMech.set(ctx.mechanics, (map = new Map()))
  if (map.has(key)) return map.get(key)!
  const v = make()
  if (map.size >= CARD_CACHE_MAX) map.delete(map.keys().next().value!)
  map.set(key, v)
  return v
}

/**
 * La question à choix d'une carte de révision, ou null si la carte se révise en se testant soi-même
 * (fait de mécanique sans réponses rédigées, note sans mauvaise réponse, carte du Mimic). Le tirage ne
 * dépend que de la carte, du jour, de ses passages (ctx.pass, ctx.seen) et des entités de la séance
 * (ctx.peers, ctx.known) : la page peut se redessiner, les choix ne bougent pas.
 *
 * Une carte d'entité a deux façons de se poser (cardForms) : la première, et une autre (dans l'autre sens, un
 * autre énoncé ou une autre citation). Elle les alterne à chaque passage, dans la journée comme d'un jour à
 * l'autre (ctx.seen + ctx.pass), en commençant par l'une ou l'autre selon la carte (startsOther). Sans autre
 * façon, la même question revient avec d'autres choix : d'autres noms que la fois d'avant quand il en reste
 * assez, au moins dans un autre ordre. Un fait ou une note revient aussi dans un autre ordre.
 *
 * Mêmes règles que le quiz : une seule bonne réponse, aucune mauvaise réponse vraie aussi pour
 * l'entité, aucun nom ni pronom qui souffle la réponse, jamais le Mimic parmi les choix, et des
 * réponses de même forme (voir homogeneous).
 */
export function questionForCard(card: Card, ctx: CardQuizContext): Question | null {
  const pass = Math.max(0, Math.floor(ctx.pass ?? 0))
  const seen = Math.max(0, Math.floor(ctx.seen ?? 0))
  const tag = pass ? `${ctx.day}#${pass}` : ctx.day
  if (card.kind === 'fact' || card.kind === 'note') {
    const rng = cardRng(card.id, tag)
    const q = card.kind === 'fact' ? factOfCard(card, ctx, rng) : noteOfCard(card, ctx, rng)
    // revenue dans la journée : pas les mêmes choix dans le même ordre que la fois d'avant
    return q && pass > 0 ? reordered(q, questionForCard(card, { ...ctx, pass: pass - 1 })) : q
  }
  const g = ctx.allGhosts.find((x) => x.id === card.ghostId)
  // le Mimic copie vitesses, seuils et comportements : il n'est jamais une mauvaise réponse, et parmi les
  // choix il serait toujours la bonne ; ses cartes se révisent en se testant soi-même
  if (!g || g.id === MIMIC) return null
  const peers = ctx.peers?.filter((id) => id !== g.id)
  const known = ctx.known?.filter((id) => id !== g.id && !peers?.includes(id))
  const optsFor = (r: Rng, avoid?: ReadonlySet<string>): Ctx => ({
    topics: [],
    ghosts: [g],
    allGhosts: ctx.allGhosts,
    mechanics: ctx.mechanics,
    count: 1,
    rng: r,
    ...(peers?.length ? { pool: new Set(peers), poolMax: CARD_PEERS, poolMin: 1 } : {}),
    ...(known?.length ? { known: new Set(known) } : {}),
    ...(avoid?.size ? { avoid } : {}),
  })
  const formsFor = (seed: string, avoid?: ReadonlySet<string>) => cardForms(card, g, optsFor(cardRng(card.id, seed), avoid))
  const done = (q: Question): Question => ({
    ...q,
    id: `q:card:${card.id}`,
    topic: CARD_TOPIC[card.kind],
    prompt: fr(q.prompt),
    explain: fr(noLeadingMais(q.explain)),
    cardId: card.id,
  })
  const finish = (b: { q: Question; form: string } | null) => (b ? { q: done(b.q), form: b.form } : null)
  const group = `${card.id}|${ctx.day}|${peers?.join(',') ?? ''}|${known?.join(',') ?? ''}`
  // la première façon, au premier tirage du jour
  const base = cachedCard(ctx, `${group}|base`, () => finish(firstForm(formsFor(ctx.day))))
  if (!base) return null
  const built = cachedCard(ctx, `${group}|${pass}|${seen}`, () => {
    // les façons qui n'ont rien donné au premier tirage du jour ne se retentent pas (le signe nommé de l'Obake,
    // introuvable : une recherche longue pour rien)
    const later = (forms: CardForm[]) => forms.slice(Math.max(0, forms.findIndex((x) => x.form === base.form)))
    let cur: { q: Question; form: string }
    if ((startsOther(card, g, ctx.allGhosts) + seen + pass) % 2 === 0) cur = pass ? (finish(firstForm(later(formsFor(tag)))) ?? base) : base
    else {
      // l'autre façon : un autre énoncé, sinon une autre citation ; sinon la même question, d'autres choix. Un
      // seuil ou une vitesse ne passe pas aux nombres (« 50 % ») : ils ne sortent qu'aussi souvent qu'au
      // premier tirage, sinon la valeur standard gagnerait plus souvent qu'à son tour
      const forms = later(formsFor(tag))
      const alternatives = forms.filter((x) => x.form !== base.form && x.form !== 'number')
      let other: { q: Question; form: string } | null = null
      let otherQuote: { q: Question; form: string } | null = null
      let same: { q: Question; form: string } | null = null
      for (const f of [...alternatives, ...forms.filter((x) => x.form === base.form)]) {
        // la même façon qu'au premier tirage : une autre citation suffit, inutile d'en essayer d'autres
        if (f.form === base.form && otherQuote) break
        const made = f.make()
        if (!made) continue
        const q = done(made)
        if (q.prompt !== base.q.prompt) {
          other = { q, form: f.form }
          break
        }
        if (!otherQuote && (q.quote ?? '') !== (base.q.quote ?? '')) otherQuote = { q, form: f.form }
        if (!same && f.form === base.form) same = { q, form: f.form }
      }
      // sans autre façon, celle de la première fois (pas une autre qui n'aurait pas son énoncé)
      cur = other ?? otherQuote ?? same ?? base
    }
    if (pass > 0) {
      // la fois d'avant, dans la journée : même énoncé, même citation ? d'autres noms parmi les choix
      const before = questionForCard(card, { ...ctx, pass: pass - 1 })
      if (before && screenOf(before) === screenOf(cur.q)) {
        const avoid = new Set(before.choices.filter((c) => !before.correct.includes(c.id)).map((c) => c.id))
        const forms = formsFor(`${tag}#same`, avoid)
        const again = finish(firstForm(forms.filter((x) => x.form === cur.form)))
        if (again) cur = again
        cur = { ...cur, q: reordered(cur.q, before) }
      }
    }
    return cur
  })
  return built ? built.q : null
}

export function isCorrect(q: Question, selected: string[]): boolean {
  if (selected.length !== q.correct.length) return false
  return q.correct.every((c) => selected.includes(c))
}
