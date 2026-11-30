# Stap voor stap

Een lokale AI app die ook met kleine modellen betrouwbaar werkt. Het model mag niets zomaar beweren: de app controleert zelf of iets echt gelukt is, of een feit echt in een bron staat, en probeert het opnieuw als het misgaat. Je ziet live alles wat de AI schrijft.

## Twee modi

**Chat** is een assistent die opzoekt in plaats van gokt.

- Gereedschappen: zoeken op internet, een pagina lezen, zoeken binnen een pagina (zoals Ctrl+F) en rekenen.
- De app opent zelf het best passende zoekresultaat, zodat ook een klein model meteen de juiste pagina heeft.
- Elk antwoord op een feitenvraag wordt gecontroleerd. Een controleur moet elke bewering letterlijk uit de bron citeren, en de app zoekt dat citaat op. Getallen moeten in de bron staan, in de juiste volgorde en bij de juiste naam.
- Lukt dat niet, dan zegt de app eerlijk dat hij het niet kon onderbouwen, in plaats van een verzonnen antwoord te geven.
- Bronnen staan onder het antwoord.

**Code** maakt en wijzigt bestanden in een eigen map per chat.

- Een opdracht wordt opgesplitst in kleine deeltaken. Elke deeltaak wordt gecontroleerd (syntax, een controleur zonder voorgeschiedenis) en bij een fout teruggedraaid en opnieuw geprobeerd. Blijft hij falen, dan wordt hij verder opgesplitst.
- Bij een bouwopdracht ("maak een website over katten") maakt een ontwerper eerst een plan: bestanden, secties en een lijst van wat erin moet zitten. Waar nodig zoekt hij echte feiten op. Daarna wordt alles in delen gebouwd, met harde ondergrenzen, zodat je geen schets van vijf regels krijgt. Een eindcontrole wijst elk punt aan in de code en laat wat ontbreekt alsnog bouwen.
- Commando's draaien alleen na jouw toestemming. Servers draaien op de achtergrond en zijn te stoppen.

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

## Privacy en veiligheid

- De app luistert alleen op 127.0.0.1 en gebruikt per start een geheim token.
- API sleutels worden op verzoek versleuteld bewaard met Windows DPAPI, alleen leesbaar voor jouw Windows account.
- Zoekvragen gaan naar DuckDuckGo, Bing of Wikipedia. Bij een cloudaanbieder gaan je vragen en de inhoud van projectbestanden naar die aanbieder.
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
