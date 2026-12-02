// « Me tester sur X » : parcours complet d'une copie par entité, sur un écran de téléphone. Chaque question est lue
// (énoncé, citation, réponses, corrigé), et le script relève ce qui cloche : une erreur dans la console, un nombre de
// questions annoncé qui n'est pas celui distribué, des choix qui seraient des noms d'entités, un défilement horizontal.
//
//   BASE=http://localhost:4391 node scripts/walk-solo.cjs <dossier de sortie>
//   BASE=https://phasmo-coach.vercel.app LIVE=1 GHOSTS=oni,demon node scripts/walk-solo.cjs <dossier de sortie>
//
// BASE : l'adresse de l'app (un `vite preview` du build, ou le site en ligne). GHOSTS : les entités à parcourir (les
// trente par défaut). LIVE=1 : passer par le proxy de la machine (HTTPS_PROXY). Le dossier de sortie reçoit walk.md (le
// texte de toutes les copies) et quelques captures. Demande Playwright, qui n'est pas une dépendance du projet.
const { chromium } = require('playwright')
const fs = require('fs')
const OUT = process.argv[2]
const BASE = process.env.BASE
const ALL = ['aswang', 'banshee', 'dayan', 'deildegast', 'demon', 'deogen', 'gallu', 'goryo', 'hantu', 'jinn', 'kormos', 'mare', 'moroi', 'myling', 'obake', 'obambo', 'oni', 'onryo', 'phantom', 'poltergeist', 'raiju', 'revenant', 'shade', 'spirit', 'thaye', 'the-mimic', 'the-twins', 'wraith', 'yokai', 'yurei']
const GHOSTS = process.env.GHOSTS ? process.env.GHOSTS.split(',') : ALL
const NAMES = ['Aswang', 'Banshee', 'Dayan', 'Deildegast', 'Démon', 'Deogen', 'Gallu', 'Goryo', 'Hantu', 'Djinn', 'Kormos', 'Cauchemar', 'Moroï', 'Myling', 'Obake', 'Obambo', 'Oni', 'Onryo', 'Fantôme', 'Poltergeist', 'Raiju', 'Revenant', 'Ombre', 'Esprit', 'Thayé', 'Le Mimic', 'Les Jumeaux', 'Spectre', 'Yokai', 'Yurei']
if (!OUT || !BASE) {
  console.error('usage : BASE=<adresse de l’app> node scripts/walk-solo.cjs <dossier de sortie>')
  process.exit(2)
}
fs.mkdirSync(OUT, { recursive: true })
const flat = (t) => t.replace(/\s+/g, ' ').trim()
const report = []
const log = (...a) => {
  report.push(a.join(' '))
  console.log(...a)
}

;(async () => {
  const browser = await chromium.launch(process.env.LIVE ? { proxy: { server: process.env.HTTPS_PROXY } } : {})
  const errors = []
  const shots = { number: false, worth: false, vf: false }
  for (const id of GHOSTS) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    const page = await ctx.newPage()
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`[${id}] console : ${m.text()}`)
    })
    page.on('pageerror', (e) => errors.push(`[${id}] pageerror : ${e.message}`))
    await page.goto(`${BASE}/#/quiz?ghost=${id}`)
    await page.waitForSelector('.qz-choice', { timeout: 20000 })
    // la page d'introduction : on quitte la copie pour la lire
    await page.locator('text=Quitter la copie').first().click()
    await page.waitForTimeout(700)
    const lead = flat(await page.locator('.qz-lead').first().innerText())
    const start = flat(await page.locator('button:has-text("Commencer le quiz"), button:has-text("Nouvelle copie")').first().innerText())
    if (id === GHOSTS[0]) {
      log(`INTRODUCTION : ${lead}`)
      await page.screenshot({ path: `${OUT}/walk-intro.png` })
    }
    const announced = Number(/\((\d+) question/i.exec(start)[1])
    await page.locator('button:has-text("Commencer le quiz"), button:has-text("Nouvelle copie")').first().click()
    await page.waitForSelector('.qz-choice')
    const head = flat(await page.locator('.filehead').first().innerText())
    const n = Number(/\/\s*(\d+)/.exec(head.replace(/ | /g, ' '))[1])
    log(`\n## ${id} : annoncé ${announced}, distribué ${n}`)
    if (announced !== n) errors.push(`[${id}] annoncé ${announced}, distribué ${n}`)
    for (let i = 0; i < n; i++) {
      await page.waitForSelector(`h1:has-text("question ${i + 1} sur ${n}")`, { state: 'attached', timeout: 15000 })
      const prompt = flat(await page.locator('.qz-prompt').innerText())
      const quote = (await page.locator('.qz-quote').count()) ? flat(await page.locator('.qz-quote').innerText()) : ''
      const labels = (await page.locator('.qz-choice .qz-label').allInnerTexts()).map(flat)
      if (labels.length > 2 && labels.every((l) => NAMES.includes(l))) errors.push(`[${id}] Q${i + 1} : choix entre des noms d'entités`)
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      if (over > 1) errors.push(`[${id}] Q${i + 1} : défilement horizontal (${over}px)`)
      const kind = /m\/s|%/.test(labels.join(' ')) && labels.length === 4 && labels.every((l) => l.length < 12) ? 'number' : /Est-ce que ça suffit|suffit-il/.test(prompt) ? 'worth' : /Vrai ou faux/.test(prompt) ? 'vf' : 'other'
      if (shots[kind] === false) {
        await page.screenshot({ path: `${OUT}/walk-${kind}.png` })
        shots[kind] = true
      }
      await page.locator('.qz-choice').first().click()
      await page.waitForSelector('.qz-explain')
      const explain = flat(await page.locator('.qz-explain').innerText())
      log(`${i + 1}. ${prompt}${quote ? ` « ${quote} »` : ''}\n     ${labels.map((l, k) => `${'ABCD'[k]}. ${l.slice(0, 120)}`).join(' | ')}\n     → ${explain.slice(0, 260)}`)
      await page.locator('.qz-next button').click()
    }
    await page.waitForSelector('text=Recommencer un quiz', { timeout: 15000 })
    if (id === GHOSTS[0]) await page.screenshot({ path: `${OUT}/walk-fin.png`, fullPage: true })
    await ctx.close()
  }
  await browser.close()
  log(`\n## erreurs : ${errors.length}`)
  for (const e of errors) log(' - ' + e)
  fs.writeFileSync(`${OUT}/walk.md`, report.join('\n') + '\n')
  process.exit(errors.length ? 1 : 0)
})().catch((e) => {
  console.error(e)
  process.exit(2)
})
