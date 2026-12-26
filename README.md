# Stap voor stap

Een lokale AI app die ook met kleine modellen betrouwbaar werkt. Het model mag niets zomaar beweren: de app controleert zelf of iets echt gelukt is, of een feit echt in een bron staat, en probeert het opnieuw als het misgaat. Je ziet live alles wat de AI schrijft.

## Twee modi

**Chat** is een assistent die ook op internet kan zoeken. Onder in beeld kies je bij Opzoeken hoe dat gaat:

- **Uit**: geen internet, het model antwoordt uit eigen kennis.
- **Gewoon** (standaard): het model zoekt als dat helpt en mag eigen kennis gebruiken. Je krijgt altijd een antwoord, maar er is geen controle achteraf.
- **Streng**: de app zoekt feiten altijd op en keurt een antwoord af als het niet in de bronnen staat.

Verder:

- Gereedschappen: zoeken op internet, een pagina lezen, zoeken binnen een pagina (zoals Ctrl+F), plekken opzoeken op [OpenStreetMap](https://www.openstreetmap.org) en een rekenmachine (ook met wortels, machten en procenten).
- Bij plekken toont de chat een kaart met de gevonden adressen, openingstijden en websites. Een klik op een plek zet de speld daar.
- De app opent zelf het best passende zoekresultaat, zodat ook een klein model meteen de juiste pagina heeft.
- In de stand Streng wordt elk antwoord op een feitenvraag gecontroleerd. Een controleur moet elke bewering letterlijk uit de bron citeren, en de app zoekt dat citaat op. Getallen moeten in de bron staan, in de juiste volgorde en bij de juiste naam.
- Songteksten haalt de chat op uit [LRCLIB](https://lrclib.net), met album en duur. Bij een bouwopdracht (bijvoorbeeld een karaokepagina) krijgt de ontwerper ook de getimede tekst.
- Lukt dat in de stand Streng niet, dan zegt de app eerlijk dat hij het niet kon onderbouwen, in plaats van een verzonnen antwoord te geven.
- Bronnen staan onder het antwoord.

**Code** maakt en wijzigt bestanden in een eigen map per chat.

- Een opdracht wordt opgesplitst in kleine deeltaken. Elke deeltaak wordt gecontroleerd (syntax, een controleur zonder voorgeschiedenis) en bij een fout teruggedraaid en opnieuw geprobeerd. Blijft hij falen, dan wordt hij verder opgesplitst.
- Bij het verkennen kan de AI ook een live website lezen, inclusief de ruwe HTML rond een stukje tekst, en op internet zoeken. Handig om een scraper bij te werken als een site veranderd is.
- Vraag je om iets te repareren en weet de planner nog niet welk bestand, dan kijkt hij eerst en plant daarna de wijziging. Wat een deeltaak al las, hoeft een volgende niet opnieuw te lezen.
- Bij een bouwopdracht ("maak een website over katten") maakt een ontwerper eerst een plan: bestanden, secties en een lijst van wat erin moet zitten. Waar nodig zoekt hij echte feiten op. Daarna wordt alles in delen gebouwd, met harde ondergrenzen, zodat je geen schets van vijf regels krijgt. Een eindcontrole wijst elk punt aan in de code en laat wat ontbreekt alsnog bouwen.
- Commando's draaien alleen na jouw toestemming. Servers draaien op de achtergrond en zijn te stoppen. Met de schakelaar boven het invoerveld laat je commando's zonder vragen draaien, tot je de pagina herlaadt.
- Met het mapje boven het invoerveld kies je de werkmap op de pc waar de app draait. In een bestaande chat geldt een nieuwe map vanaf je volgende opdracht.
- npm en cargo draaien altijd in de map met `package.json` of `Cargo.toml`, nooit erboven.

## Bestanden meesturen

Voeg bestanden toe met de paperclip, door ze in het venster te slepen of door een schermafbeelding te plakken. Dat werkt in beide modi. Het origineel komt in de map `bijlagen` van de werkmap, tenzij precies dat bestand er al staat.

- **Afbeeldingen en geluid** gaan direct naar het model als dat ze aankan. De app vraagt dat na bij de aanbieder. Zegt die niets, dan probeert de app het één keer met een klein verzoek.
- Grote foto's worden verkleind en geluid wordt omgezet naar wav (hoogstens 10 minuten), alleen voor het model. Het origineel blijft zoals het was.
- **Kan het model het niet, of is het een ander soort bestand,** dan krijgt het een verwijzing naar het bestand. In de codemodus kan het daar een commando of script op loslaten. In de chatmodus zegt het eerlijk dat het er niet in kan kijken.
- **Tekstbestanden** leest de AI zelf, ook in de chatmodus.
- Een vervolgvraag over "de foto" of "dat bestand" stuurt de bijlage opnieuw mee.

## Wat je nodig hebt

- Windows 10 of 11 (het bewaren van sleutels gebruikt Windows DPAPI)
- Voor de exe niets extra. Vanuit de broncode: [Node.js](https://nodejs.org) 22 of nieuwer
- Een model: lokaal via [Ollama](https://ollama.com), LM Studio of llama.cpp, of in de cloud via een van de ruim twintig aanbieders (Groq, OpenAI, Anthropic, Google, OpenRouter, Mistral en meer)

Voor lokaal gebruik werkt `qwen3:4b` goed op een videokaart met 8 GB:

```powershell
ollama pull qwen3:4b
```

## Starten

**Met de exe:** download `StapVoorStap.exe` bij [Releases](https://github.com/JustMrKoala/stap-voor-stap/releases) en dubbelklik erop. Er opent een venster dat de app draait, en je browser opent vanzelf. Sluit dat venster om te stoppen. Projecten komen in `Documenten\Stap voor stap`. De exe is niet ondertekend, dus Windows SmartScreen kan waarschuwen: kies dan "Meer informatie" en "Toch uitvoeren".

**Vanuit de broncode:**

```powershell
powershell -ExecutionPolicy Bypass -File app\start.ps1
```

De browser opent vanzelf op http://127.0.0.1:4242. Kies bij Instellingen een aanbieder en model. Zonder eigen map krijgt elke chat een eigen map in `projects`.

## Bundel: meerdere aanbieders samen

Kies bij Instellingen de aanbieder "Bundel (doorschakelen)" en zet er aanbieders in, elk met een model, op volgorde. De app probeert de eerste. Zit die aan zijn limiet, geeft hij een storing of is het verzoek te groot, dan neemt de volgende het meteen over, zonder te wachten. Een aanbieder die net een limiet gaf, slaat de bundel even over. Zo tellen bijvoorbeeld de gratis limieten van Groq, Cerebras en OpenRouter bij elkaar op.

## Servicemodus: je eigen AI service

Bij de eerste start vraagt de app of je hem voor jezelf gebruikt of als service voor anderen. Later wissel je dat bij Instellingen. Terugzetten naar alleen voor jou kan de beheerder alleen op de pc waar de service draait. Alleen voor jou betekent: alleen op deze pc, zonder account. Als service wordt de app een site waar mensen een account maken en inloggen.

Je kunt de keuze ook vastzetten:

```powershell
$env:SERVICE='1'; node app\server.mjs
```

Of met de exe: `StapVoorStap.exe --service`. Met `SERVICE=0` ligt de app vast op alleen voor jou. Een vastgezette keuze kun je niet bij Instellingen wijzigen.

- **Beheerder:** het eerste account wordt beheerder. Die stelt de aanbieders, sleutels en de bundel in, bepaalt of iedereen een account mag maken of alleen met een uitnodigingscode, en kan accounts verwijderen of beheerder maken.
- **Gebruikers:** elke gebruiker heeft eigen chats, projecten, systeemprompt en een eigen map. Gebruikers zien alleen aanbieders die de beheerder heeft ingesteld, nooit de sleutels.
- **Geen commando's:** in de codemodus kunnen gebruikers bestanden laten maken en wijzigen, maar er draaien nooit commando's of servers op de server. Met de knop Bestanden bekijken ze hun bestanden, en een gemaakte website openen ze afgeschermd van de app.
- **Veiligheid:** wachtwoorden worden met scrypt opgeslagen, sessies in een cookie die scripts niet kunnen lezen, en na vijf foute pogingen moet je steeds langer wachten.

Instellingen via omgevingsvariabelen:

| Variabele | Betekenis | Standaard |
|---|---|---|
| `PORT` | poort | 4242 |
| `HOST` | adres waarop hij luistert | 0.0.0.0 in de servicemodus |
| `MAX_RUNS` | opdrachten tegelijk, voor alle gebruikers samen | 2 |
| `DATA_DIR` | accounts, chats en instellingen | `%APPDATA%\stap-voor-stap` |
| `PROJECTS_DIR` | bestanden van de gebruikers | map `projects` |
| `TRUST_PROXY` | `1` achter een reverse proxy, voor het echte IP adres en https | uit |
| `COOKIE_SECURE` | `1` om de cookie alleen over https te sturen | uit |

Zet de service achter een reverse proxy met https (bijvoorbeeld Caddy of nginx) voordat je hem op internet zet. Sleutels versleuteld bewaren werkt alleen op Windows. Op Linux geef je ze mee als omgevingsvariabele, zoals `GROQ_API_KEY`.

## Toegang op afstand (alleen voor jou)

Wil je je eigen app ook buiten huis gebruiken, zonder er een service van te maken? Zet dan bij Instellingen onder Toegang op afstand een wachtwoord van minstens 10 tekens. Zolang dat uit staat, weigert de app alles wat niet van deze pc zelf komt.

- Van buiten zie je eerst een inlogscherm. Na inloggen kun je alles wat je op de pc kunt, ook commando's laten uitvoeren. Kies dus een sterk wachtwoord.
- Na vijf foute pogingen moet je steeds langer wachten. Een nieuw wachtwoord of uitzetten logt iedereen op afstand uit.
- Instellen en uitzetten kan alleen op de pc zelf.
- Met [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) start de app zelf een Cloudflare tunnel. Maak die eenmalig aan met `cloudflared tunnel create <naam>` en `cloudflared tunnel route dns <naam> <adres>`, en vul de naam en het adres in bij Instellingen. De tunnel draait zolang de app draait.

## Privacy en veiligheid

- De app luistert alleen op 127.0.0.1 en gebruikt per start een geheim token.
- API sleutels worden op verzoek versleuteld bewaard met Windows DPAPI, alleen leesbaar voor jouw Windows account.
- Zoekvragen gaan naar DuckDuckGo, Bing of Wikipedia, en vragen naar plekken naar OpenStreetMap (Nominatim). Bij een cloudaanbieder gaan je vragen, je bijlagen en de inhoud van projectbestanden naar die aanbieder.
- Pagina's op je eigen pc of in je thuisnetwerk worden nooit geopend.
- Bestanden buiten de projectmap kan de AI niet aanraken.

## Bekende beperkingen

- Zoekmachines weren automatische verzoeken soms. De app valt dan terug op Wikipedia, dat goed is voor feiten maar niet voor nieuws.
- Gratis cloudaccounts hebben limieten per minuut en per dag. Een hele website bouwen kost al snel 200.000 tokens.
- Kleine lokale modellen zijn traag en laten soms details weg, maar door de controles verzinnen ze minder.

## Overige bestanden

- `bench.mjs` en `app/bench.mjs`: een vaste set taken om modellen en de app te vergelijken.
- `proxy.mjs` en `start.ps1`: een eerder experiment, een tussenlaag tussen opencode en Ollama.
- `tools/maak-exe.mjs`: bouwt `dist/StapVoorStap.exe` met `node tools/maak-exe.mjs`.

## Licentie

MIT, zie [LICENSE](LICENSE).
