# 📰 Persoonlijk Nieuws Dashboard

Dit project verzamelt automatisch nieuwsartikelen waarin een specifieke naam voorkomt en presenteert ze op een filterbare, doorzoekbare webpagina via GitHub Pages.

[Link naar de live demo-pagina](https://markeijbaard.nl/inhetnieuws/)

---

## ✨ Kenmerken

* **Twee-laags naamfilter**: een artikel komt er alleen in als de naam aantoonbaar voorkomt — in de titel/beschrijving (laag 1) óf in de artikelpagina zelf (laag 2, met cache). Niets glipt erdoorheen.
* **Poortwachter in CI**: elke workflow-run valideert het volledige archief (schema, datums, duplicaten, naamvermelding). Faalt de validatie, dan wordt er niets gepubliceerd.
* **Robuust**: per-feed fouttolerantie, timeout + retry, veiligheidsstop tegen onbedoeld krimpend archief.
* **Automatische updates**: elke 4 uur via GitHub Actions.
* **Moderne interface**: card grid met zoekveld, filter op bron én jaar, "Nieuw"-badges en "toon meer"-paginering.
* **XSS-veilig**: alle feeddata wordt als tekst gerenderd, nooit als HTML.
* **Volledig gratis**: draait op GitHub Actions & Pages.

---

## 🏗️ Architectuur

```
config.json                      ← zoektermen, feeds, bestandspaden
.github/scripts/newslib.js       ← gedeelde kernbibliotheek
.github/scripts/update_news.js   ← elke 4 uur: ophalen + filteren + mergen
.github/scripts/validate_news.js ← poortwachter: valideert vóór publicatie
.github/scripts/clean_archive.js ← eenmalige (her)sanering van het archief
data/news.json                   ← het gevalideerde archief
data/bodycheck_cache.json        ← cache van pagina-controles
data/review_articles.json        ← niet-verifieerbare artikelen (paywall)
```

Elk artikel in `data/news.json` heeft een `match`-veld dat de bewijsvoering vastlegt:
`meta` (naam in titel/beschrijving), `body` (naam in artikelpagina), of `archive` (handmatig goedgekeurd). Artikelen die niet te controleren zijn (betaalmuur, onopgeloste Google-link) worden niet gepubliceerd maar komen in `data/review_articles.json`.

### Naamgenoten uitsluiten

- **`searchTerms`** — de naam waarop gezocht wordt, bijvoorbeeld je achternaam.
- **`excludeNames`** — naamgenoten. Noemt een tekst zo'n naam, dan telt een losse achternaam daarin niet mee.
- **`confirmNames`** — ondubbelzinnige schrijfwijzen van jou. Die tellen altijd, ook als er een naamgenoot in hetzelfde artikel staat.

---

## 🚀 Installatie & Configuratie

### Stap 1: Repository opzetten

1. Maak een nieuwe **publieke** repository aan en zet alle bestanden erin.
2. Pas `config.json` aan: je eigen `searchTerms`, `confirmNames` en `excludeNames`, en eventueel andere `directFeeds`.
3. Vervang `[HIER JE NAAM]` in `index.html`.

### Stap 2: Google Nieuws-zoekfeed (optioneel vangnet)

1. Maak via [RSS.app](https://rss.app/) of een vergelijkbare dienst een RSS-feed van een Google Nieuws-zoekopdracht **op je naam**.
2. Voeg de feed-URL toe als repository secret: **Settings > Secrets and variables > Actions**, naam `RSS_FEED_URL`.
3. Ook artikelen uit deze feed worden op naam gecontroleerd. Lukt dat niet, dan komen ze in het reviewbestand.

### Stap 3: GitHub Pages activeren

1. Ga naar **Settings > Pages** en kies bij "Source" de optie **GitHub Actions**.

### Stap 4: Live gaan

1. Push alles naar `main`.
2. Start de **Fetch News** workflow handmatig via het Actions-tabblad voor de eerste artikelen.

---

## ➕ Een nieuwsbron toevoegen

Een bron is niets meer dan een RSS- of Atom-feed. Er is geen scraping en geen bron-specifieke code: voeg een regel toe aan `directFeeds` in `config.json` en klaar.

```json
{ "url": "https://www.dewoudenberger.nl/rss", "source_id": "dewoudenberger.nl" }
```

- **`url`** — de feed-URL. Redirects worden gevolgd, dus zowel `/rss` als `/feed/` werkt meestal.
- **`source_id`** — wordt letterlijk gebruikt als label op de filterknop en op de kaart. De knoppen worden uit de data afgeleid, dus je hoeft aan de frontend niets te wijzigen.

Drie dingen om rekening mee te houden:

1. **De volgorde bepaalt wie een gedeeld verhaal krijgt.** Ontdubbelen gebeurt op titel over álle bronnen heen (`getDedupKey`), en de eerste feed in de array wint. Zet de bron die je bij een gedeeld bericht wilt zien dus bovenaan.
2. **`maxBodyChecksPerRun` is een gedeeld budget.** Artikelen zonder de naam in titel of samenvatting worden op paginaniveau gecontroleerd, en dat budget wordt in feed-volgorde opgemaakt. Voeg je feeds toe, verhoog dit dan mee. De Google-zoekfeed heeft een eigen budget (`maxSearchChecksPerRun`). De uitkomsten worden per URL gecached, dus de druk is vooral hoog in de eerste paar runs.
3. **Feeds zonder afbeeldingen zijn prima.** Levert een feed geen `enclosure`/`media:content`, dan valt de kaart terug op de fallback-stijl.

Test een nieuwe bron eerst zonder het archief te raken: maak een kopie van `config.json` waarin `dataFile`, `cacheFile` en `reviewFile` naar een tijdelijke map wijzen, en draai `NEWS_CONFIG=<kopie> node .github/scripts/update_news.js`.

---

## 🧹 Archief opnieuw saneren

Draai lokaal (Node 20+):

```bash
npm install fast-xml-parser
node .github/scripts/clean_archive.js
```

Elk artikel wordt getoetst op naamvermelding. Verwijderde artikelen komen in `data/removed_articles.json`, niet-verifieerbare (paywall) in `data/review_articles.json`. Review-items die je wilt behouden zet je terug in `data/news.json` met `"match": "archive"`.
