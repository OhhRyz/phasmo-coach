#!/usr/bin/env python3
"""Preuves par mutation des verrous de « Me tester sur X » (src/engine/solo.test.ts).

Un verrou de test ne vaut que s'il échoue quand on réintroduit la faute qu'il garde. Chaque mutation ci-dessous
réintroduit UNE faute dans le moteur (src/engine/solo.ts ou src/engine/quiz.ts), lance le ou les verrous qui doivent
l'attraper, puis remet le fichier dans son état d'origine. Une mutation qu'aucun verrou n'attrape s'affiche
« NON ATTRAPÉE » : le verrou est à renforcer, ou le code qu'elle touche ne sert plus.

    python3 scripts/mutations.py              toutes les mutations, l'une après l'autre (une demi-minute chacune)
    python3 scripts/mutations.py n2_cold t2   celles-là seulement
    python3 scripts/mutations.py --list       leurs noms et ce qu'elles réintroduisent
    python3 scripts/mutations.py --check      chacune s'applique-t-elle encore au code (sans lancer les tests) ?

À lancer sur un dépôt sans modification en cours dans src/engine/solo.ts et src/engine/quiz.ts, et seul (pas de
build ni d'autre suite de tests en même temps). Quand une ligne du moteur change, la mutation qui la vise ne
s'applique plus : `--check` le dit, et le texte cherché est à remettre à jour ici.

Les preuves des verrous posés avant le 26 novembre 2026 (une soixantaine) vivaient dans un dossier de travail qui
n'a pas été conservé : elles sont à réécrire ici quand les verrous concernés seront repris.
"""
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FILES = {'solo': 'src/engine/solo.ts', 'quiz': 'src/engine/quiz.ts'}
TESTS = 'src/engine/solo.test.ts'

LOCK_26 = 'relecture du code du 26 novembre 2026'
LOCK_25_TRAPS = 'relecture du 25 novembre 2026 : pas de piège'
LOCK_25_TRUTH = 'vérification de vérité du 25 novembre 2026'

# nom : (ce que la mutation réintroduit, le motif des verrous à lancer (-t), [(fichier, texte cherché, texte mis à la place)])
MUTATIONS = {
    # ---------- les mesures (quiz.ts : MEASURE, measuresOf, sharesMeasure) ----------
    'n_list': (
        'seule la dernière valeur d’une suite est une mesure (« 4,5 / 6 / 7,5 m » ne cite plus que 7,5 m)',
        LOCK_26,
        [('quiz', r'\s*(?:\/|–|-|à)\s*)*)(\d+(?:,\d+)?)\s?(min(?:utes?)?|m|s|%)', r'\s*(?:￿)\s*)*)(\d+(?:,\d+)?)\s?(min(?:utes?)?|m|s|%)')],
    ),
    'n_minutes': (
        'une durée en minutes ne se compte plus en secondes (« 1 min » n’est plus le « 60 s » du Démon)',
        LOCK_26,
        [('quiz', "(m[3].startsWith('min') ? `${Math.round(Number(v.replace(',', '.')) * 60)} s` : `${v} ${m[3]}`)", '`${v} ${m[3]}`')],
    ),
    'n2_et': (
        '« et » joint de nouveau les valeurs d’une suite (« 6 m au rang 2 et 7,5 m au rang 3 » cite « 2 m »)',
        LOCK_26,
        [('quiz', r'\s*(?:\/|–|-|à)\s*)*)(\d+(?:,\d+)?)\s?(min(?:utes?)?|m|s|%)', r'\s*(?:\/|–|-|à|ou|et)\s*)*)(\d+(?:,\d+)?)\s?(min(?:utes?)?|m|s|%)')],
    ),
    'n2_fiche': (
        'les mesures de X ne sont plus que celles de ses signes posables (le « 33 % de chances » du Deogen à la Spirit Box n’est pas lu)',
        LOCK_26,
        [('quiz', '...[...o.tells, ...o.behaviors, ...o.abilities].map((t) => t.text)].flatMap(measuresOf)', '...o.tells.filter((t) => t.zeroEvidence).map((t) => t.text)].flatMap(measuresOf)')],
    ),
    'n2_shorter': (
        '« 20 % plus courte » (l’Obambo) se propose de nouveau au Démon (« Peut rechasser 20 s… »)',
        LOCK_26,
        [('quiz', ' || [...text.matchAll(SHORTER_BY)].some((m) => mine!.has(`${m[1] ?? m[2]} s`))', '')],
    ),
    'v_percent': (
        'les pourcentages ne sont plus des mesures (« … 15 % de santé mentale » face à la Banshee)',
        LOCK_25_TRUTH,
        [('quiz', r'\s?(min(?:utes?)?|m|s|%)(?![\p{L}\d/])/gu', r'\s?(min(?:utes?)?|m|s)(?![\p{L}\d/])/gu')],
    ),
    # ---------- les tournures (quiz.ts : TURNS, sameTurn) ----------
    'n_interact': (
        '« interagit plus souvent » (le Poltergeist) n’est plus la tournure de « plus actif » (l’Oni, le Yokai)',
        LOCK_26,
        [('quiz', r'(?:(?:plus|très)\s+acti(?:fs?|ves?)|interagi\p{L}*\s+plus\s+souvent)(?!\p{L})/iu', r'(?:(?:plus|très)\s+acti(?:fs?|ves?))(?!\p{L})/iu')],
    ),
    'n_modal': (
        'la tournure de chasse exige de nouveau le mot « peut » (« Chasse dès 75 %… » n’est pas vue)',
        LOCK_26,
        [('quiz', r"/(?<!\p{L})(?:peu(?:t|vent)\s+chasser|chasse(?:nt)?)\s+(?:à|dès|jusqu[’']à)\s+\d+\s?%/iu", r"/(?<!\p{L})peu(?:t|vent)\s+chasser\s+(?:à|dès|jusqu[’']à)\s+\d+\s?%/iu")],
    ),
    'n2_at': (
        'la tournure de chasse ne lit plus « chasse à N % » (l’Obambo reçoit encore « Chasse dès 75 %… »)',
        LOCK_26,
        [('quiz', "\\s+(?:à|dès|jusqu[’']à)\\s+\\d+\\s?%/iu,\n  /(?<!\\p{L})(?:état", "\\s+(?:dès|jusqu[’']à)\\s+\\d+\\s?%/iu,\n  /(?<!\\p{L})(?:état")],
    ),
    'n2_states': (
        'le Gallu et l’Obambo s’échangent de nouveau leurs signes d’états (« Enragé : … », « … en état agressif… »)',
        LOCK_26,
        [('quiz', "  /(?<!\\p{L})(?:état\\s+(?:calme|agressif|enragé|affaibli|normal)(?!\\p{L})|(?:calme|agressif|enragé|affaibli)\\s*[:/·])/iu,\n", "  /$^/u,\n")],
    ),
    'n2_nearby': (
        '« Capacité : −25 % de santé à un joueur proche… » (le Djinn) se propose de nouveau au Yurei',
        LOCK_26,
        [('quiz', "  /santé[^.;·]*(?<!\\p{L})joueurs?\\s+proches?(?!\\p{L})/iu,\n", "  /$^/u,\n")],
    ),
    'd_dayan': (
        '« pas d’accélération en ligne de vue » (la Dayan) n’est plus la tournure de « vitesse fixe » : le signe du Raiju lui est proposé',
        LOCK_25_TRUTH,
        [('quiz', r"(?:vitesse\s+(?:devient\s+)?fixe|pas\s+d[’']accélération\s+en\s+ligne\s+de\s+vue)(?!\p{L})/iu", r'(?:vitesse\s+(?:devient\s+)?fixe)(?!\p{L})/iu')],
    ),
    'd_dayan_facet': (
        'la table des faits ne reconnaît plus le signe de la Dayan « À moins de 10 m de toi, pas d’accélération en ligne de vue »',
        'une ligne de fiche que la table des faits',
        [('solo', r"['fixe', /fix[eé]|(?:plus|pas) d[’']accélération|", r"['fixe', /fix[eé]|plus d[’']accélération|")],
    ),
    'd_goryo_os': (
        'la table des faits ne distingue plus l’os du Goryo de ses deux autres faits d’errance : sa question ne rentre plus dans aucune copie',
        'les questions rédigées pour les fiches courtes|une ligne de fiche que la table des faits',
        [('solo', "      ['os', /(?<!\\p{L})os(?!\\p{L})/iu],\n", '')],
    ),
    # ---------- les autres garde-fous du mode strict (quiz.ts) ----------
    'n_range': (
        'une vitesse qui change en continu (le Deogen, « 3,0 m/s loin → 0,4 m/s près ») compte pour une plage',
        LOCK_26,
        [('quiz', "  if (!isRange || max == null) return false\n  const cited", "  if ((!isRange && !/→/u.test(o.speed.summary)) || max == null) return false\n  const cited")],
    ),
    'v_range': (
        'une mauvaise réponse peut de nouveau citer une vitesse que X peut avoir (« Vitesse fixe de 2,5 m/s » face au Deildegast)',
        LOCK_25_TRUTH,
        [('quiz', ' && !inSpeedRange(s.text, x) && !sameLineOfSight(s.text, x)', ' && !sameLineOfSight(s.text, x)')],
    ),
    'n2_los': (
        'une phrase qui dit de la ligne de vue ce qui est vrai de X n’est plus écartée que par les règles de forme',
        LOCK_26,
        [('quiz', ' && !sameLineOfSight(s.text, x) && !HALF_TRUE_OF_MANY.test(s.text)))', ' && !HALF_TRUE_OF_MANY.test(s.text)))')],
    ),
    # ---------- un signe qui ne peut pas se poser (quiz.ts : signAskable ; solo.ts : askableSeeds) ----------
    'n_unsound': (
        'signAskable écarte des signes posables (elle veut trente entités parmi les mauvaises réponses)',
        LOCK_26,
        [('quiz', "    if (new Set(usable.map((o) => o.value.ghost.id)).size < 3) return false\n", "    if (new Set(usable.map((o) => o.value.ghost.id)).size < 30) return false\n")],
    ),
    'n_askable': (
        'un signe qu’aucune mauvaise réponse ne peut entourer revient dans la réserve (les signes en m/s du Deildegast : huit essais perdus chacun)',
        LOCK_26,
        [('solo', 'const askableSeeds = memo((x, all): Seed[] => seedsFor(x, all).filter((s) => !s.askable || s.askable()))', 'const askableSeeds = memo((x, all): Seed[] => seedsFor(x, all))')],
    ),
    'n2_cold': (
        'les trente fiches sont vérifiées dès la première copie d’une session (une centaine de millisecondes de plus à froid)',
        LOCK_26,
        [('solo', "  return everySeed(x, all).filter((s) => !out.has(s.id))\n})", "  return everySeed(x, all).filter((s) => !out.has(s.id) && (!s.askable || s.askable()))\n})")],
    ),
    'r_follows': (
        '« Reprend une vitesse normale… » (le Djinn), qui ne se comprend pas seul, redevient une question de la réserve',
        LOCK_25_TRAPS,
        [('quiz', ' || NEEDS_CONTEXT.test(text) || text.length > 200) return false', ' || text.length > 200) return false')],
    ),
    # ---------- les niveaux de chasse (solo.ts : HUNTS_AT, NOT_BEFORE, SAID_THRESHOLD, huntsThatEarly) ----------
    'n_duration': (
        'tout pourcentage placé après « chasse » redevient un niveau de chasse (« Chasse lancée en état agressif : 20 % plus courte »)',
        LOCK_26,
        [(
            'solo',
            r"const HUNTS_AT = /(?:(?<!ne\s)(?<!n[’'])(?<!\p{L})(?:peut|peuvent)\s+(?:\p{L}+\s+)?chasser(?:(?!\savant\s)[^.;·\d])*?|(?<!\p{L})chasse(?:nt)?\s+(?:à|dès|jusqu[’']à|à\s+partir\s+de)\s+|≤\s*)(\d+)\s?%(?!\s+seulement)/giu",
            r'const HUNTS_AT = /(?:(?:peut|peuvent)\s+chasser|(?<!\p{L})chasse(?:nt)?(?!\p{L}))[^.;·]*?(\d+)\s?%/giu',
        )],
    ),
    'v_hunts': (
        '« chasse à 40 % » (le Gallu) redevient une mauvaise réponse pour une entité qui chasse à 40 %',
        LOCK_25_TRUTH,
        [('solo', r"|(?<!\p{L})chasse(?:nt)?\s+(?:à|dès|jusqu[’']à|à\s+partir\s+de)\s+|≤\s*)(\d+)\s?%(?!\s+seulement)/giu", r'|≤\s*)(\d+)\s?%(?!\s+seulement)/giu')],
    ),
    't2': (
        '« Peut chasser à 65 %… » redevient une mauvaise réponse pour une entité qui chasse déjà à ce niveau',
        f'une mauvaise réponse de « lequel de ces signes|{LOCK_26}',
        [('solo', '    if (owners.some((o) => !o) || others.some((c) => huntsThatEarly(c.label, x))) return null', '    if (owners.some((o) => !o)) return null')],
    ),
    'n_restrict': (
        'une restriction (« seulement à 45 % », « pas avant 40 % ») se propose de nouveau à une entité qui ne chasse jamais plus tôt (l’Ombre)',
        LOCK_26,
        [('solo', "  if (at.some((n) => top >= n) || notBefore.some((n) => top <= n)) return true\n", "  if (at.some((n) => top >= n)) return true\n")],
    ),
    'n_ranged': (
        'un seuil dit comme tel (« Seuil de chasse 40 % ») se propose comme faux au Thayé, dont le seuil descend de 75 à 15 %',
        LOCK_26,
        [('solo', "  return /→/u.test(x.huntSanity.summary) && [...at, ...notBefore, ...said].some((n) => n >= Math.min(...all) && n <= top)\n", "  return false\n")],
    ),
    'n2_avant': (
        '« il ne peut pas chasser avant 40 % » n’est plus lu comme une restriction',
        LOCK_26,
        [('solo', r"const NOT_BEFORE = /(?:pas\s+(?:chasser\s+)?avant|seulement\s+à|(?<!\p{L})qu[’']à)", r"const NOT_BEFORE = /(?:pas\s+avant|seulement\s+à|(?<!\p{L})qu[’']à)")],
    ),
    'n2_ecart': (
        '« chaque seuil est en réalité 1 % plus bas que prévu » se lit comme un seuil de 1 %',
        LOCK_26,
        [('solo', r'(\d+)\s?%(?!\s+(?:plus|de\s+(?:moins|plus))(?!\p{L}))/giu', r'(\d+)\s?%/giu')],
    ),
    # ---------- le quiz général (quiz.ts : speedStandard, sanityStandard) ----------
    'n_family': (
        'toute entité à 1,7 m/s redevient une bonne réponse de « … comme une entité standard ? » (la Dayan)',
        LOCK_26,
        [('quiz', "if (baseSpeed(g) !== STANDARD_SPEED || speedFamily(g) !== 'normale') return null", 'if (baseSpeed(g) !== STANDARD_SPEED) return null')],
    ),
    'n_family2': (
        'de même pour le seuil : la Banshee, la Dayan… redeviennent « comme une entité standard »',
        LOCK_26,
        [('quiz', "if (baseSanity(g) !== STANDARD_SANITY || sanityFamily(g) !== 'normale') return null", 'if (baseSanity(g) !== STANDARD_SANITY) return null')],
    ),
    # ---------- un même fait, l'ordre des questions (solo.ts) ----------
    'd4c': (
        'la scène du Kormos « sprinte à une vingtaine de mètres » peut de nouveau passer avant « À quelle distance… ? »',
        'D4. un même fait',
        [('solo', 'return [...hard, ...soft.filter((k) => ownObject(s.who, k)).map((k) => `${k}/P`), ...lineKeys(s)]', 'return [...hard, ...lineKeys(s)]')],
    ),
    'std': (
        'la vitesse et le seuil standards sont de nouveau rationnés (8 copies sur 100)',
        'c. une entité « normale »',
        [('solo', 'const SOLO_STANDARD = { san: 1, spd: 1, authored: 1 } as const', 'const SOLO_STANDARD = { san: 0.08, spd: 0.08, authored: 0.5 } as const')],
    ),
}


def read(key):
    return open(os.path.join(ROOT, FILES[key]), encoding='utf-8').read()


def write(key, text):
    open(os.path.join(ROOT, FILES[key]), 'w', encoding='utf-8').write(text)


def mutated(name, originals):
    """Les fichiers après la mutation ; lève une erreur si un texte cherché n'est pas là exactement une fois."""
    out = dict(originals)
    for key, old, new in MUTATIONS[name][2]:
        count = out[key].count(old)
        if count != 1:
            raise ValueError(f'{name} : {count} occurrence(s) dans {FILES[key]} (une attendue) de : {old[:90]}')
        out[key] = out[key].replace(old, new)
    return out


def run(name, originals):
    doc, pattern, _ = MUTATIONS[name]
    after = mutated(name, originals)
    changed = [k for k in originals if after[k] != originals[k]]
    try:
        for k in changed:
            write(k, after[k])
        done = subprocess.run(['npx', 'vitest', 'run', TESTS, '-t', pattern], cwd=ROOT, capture_output=True, text=True)
        text = done.stdout + done.stderr
    finally:
        for k in changed:
            write(k, originals[k])
    failed = [re.sub(r'\s+\d+ms$', '', line.strip()) for line in text.splitlines() if re.search(r'^\s*× ', line)]
    reasons = [line.strip() for line in text.splitlines() if line.startswith(('AssertionError', 'Error:', 'TypeError', 'ReferenceError'))]
    summary = re.search(r'Tests\s+(.*)', text)
    print(f'=== {name} : {doc}')
    for line in failed[:3]:
        print('    ×', line[2:150])
    for line in reasons[:2]:
        print('    →', line[:300])
    print('    ', summary.group(0) if summary else text[-300:].strip())
    if not failed:
        print('     NON ATTRAPÉE')
    return bool(failed)


def main(args):
    if args == ['--list']:
        for name, (doc, pattern, _) in MUTATIONS.items():
            print(f'{name:11s} {doc}  [{pattern}]')
        return 0
    originals = {k: read(k) for k in FILES}
    if args == ['--check']:
        broken = 0
        for name in MUTATIONS:
            try:
                mutated(name, originals)
            except ValueError as error:
                broken += 1
                print(error)
        print(f'{len(MUTATIONS)} mutations, {broken} qui ne s’appliquent plus')
        return 1 if broken else 0
    names = args or list(MUTATIONS)
    unknown = [n for n in names if n not in MUTATIONS]
    if unknown:
        print('mutation inconnue :', ', '.join(unknown))
        return 2
    missed = [n for n in names if not run(n, originals)]
    print(f'\n{len(names)} mutations lancées, {len(missed)} non attrapée(s){" : " + ", ".join(missed) if missed else ""}')
    return 1 if missed else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
