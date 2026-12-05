# Unthrottle im Detail

![Unthrottle-Cockpit: Anbieter-Kacheln, Ausweichkette und Kontingent-Balken](preview.svg)

Unthrottle registriert einen LLM-Adapter an der Schnittstelle von DeepSeek Harness
und macht aus den Abos und API-Keys, die jemand schon bezahlt, gewöhnliche
Harness-Routen.

## Wie eine Anfrage läuft

1. DSH wählt die Route `anthropic`, `xai`, eine BYOK-Anbieter-ID oder `pool/<id>`.
2. Der Adapter löst die Zugangsdaten auf:
   - Abo-Routen nutzen den Grant `unthrottle/<provider>` in
     `$DSH_HOME/.credentials.yaml`, kurz vor Ablauf unter der Sperre der Harness
     erneuert;
   - BYOK-Routen lesen den Ref aus `auth.env` des Deskriptors aus demselben
     Speicher, danach aus der Prozessumgebung.
3. Das Anbieter-Modul baut die Anfrage (Messages, Responses, Chat Completions oder
   Gemini contents), streamt sie und liefert das Chunk-Vokabular der Harness.
   Verbrauch und Ratenlimit-Header speisen das Cockpit, ohne Prompt-Text zu
   protokollieren.
4. Eine `pool`-Route geht ihre Mitglieder der Reihe nach durch, bindet eine
   Sitzung an das Mitglied, das zuletzt geantwortet hat, und weicht bei Auth-,
   Ratenlimit-, Transportfehlern und ausbleibendem ersten Chunk aus. Ein voll
   ausgeschöpftes Plan-Fenster oder ein Plan mit zu wenigen gelernten
   Restaufrufen rückt ein Mitglied nach hinten. Bricht eine Antwort ab, nachdem
   sie begonnen hat, geht es weiter: vollständige Tool-Calls beenden den Schritt,
   sonst setzt das nächste bereite Mitglied den gezeigten Text fort
   (`pool.continuation`). `pool.rescue` grenzt das ein (`tools`: nur ein
   Abbruch mitten im JSON eines Tool-Calls; `metered`: nur wenn das erneute
   Senden des Prompts höchstens `pool.rescueBudgetShare` des Fensters beim
   nächsten Mitglied kostet). Bevor ein Mitglied gefragt wird, bepreist der
   Fit-Check (`claudeFitCheck`), was sein Prompt mindestens von den
   Plan-Fenstern des Mitglieds kostet; `enforce` überspringt ein Mitglied ohne
   Platz. Bricht der Strom mitten im JSON eines einzelnen offenen Tool-Calls
   ab, wird der Call vervollständigt (`pool.halfJson`, standardmäßig nur für
   Lese-Tools): geschlossen, wenn die Argumente schon zum Schema passen, sonst
   vom nächsten Mitglied in einer kurzen Anfrage neu erzeugt, die jedes
   vollständige Feld behalten muss; erst dann endet der Schritt mit dem
   ganzen Call. Ein Turn hält fest, was eine Rettung gekostet hat, und jeder
   gescheiterte Versuch, der Kontingent verbraucht hat, ist eine eigene
   Ledger-Zeile. Von einem Anbieter (bei Anthropic: von einem Konto)
   signiertes Thinking schickt die Failover-Reihe zuerst zu den Mitgliedern,
   die es wiederverwenden können (`reasoningDrop` markiert einen
   Turn ohne es), und in einer Tool-Schleife bleibt die Sitzung beim Mitglied
   mit warmem Cache, auch wenn dessen Plan fast verbraucht ist
   (`pool.cacheSafe`).
5. Aus den Plan-Headern und dem Listenpreis jedes Aufrufs lernt Unthrottle, was
   ein Prozent eines Plan-Fensters wert ist; eine Anfrage, deren Prompt-Cache
   verfehlt wird, nennt den Abschnitt, der sich seit der vorigen geändert hat
   (Tools, System, Verlauf), die neu geschriebenen Tokens und, aus der vom
   Anbieter tatsächlich geschriebenen Lebensdauer, ob der Eintrag abgelaufen
   oder verdrängt wurde.
6. Das Turn-Protokoll hält Route, Mitglied, Ausweichversuche und den Plan-Anteil
   je Sitzung fest, für die Markierung unter der Antwort; der Anteil bepreist die
   vom Anbieter gemeldete Cache-Schreib-Aufteilung, sonst die angefragte TTL.
7. Dieselben Intervalle tragen in einer zweiten Datei die Token-Klassen ihrer
   Aufrufe (ungecachte Eingabe, Cache-Lesen, 5m- und 1h-Cache-Schreiben,
   Ausgabe, je gewichtet mit dem Listen-Eingabepreis des Modells und noch einmal
   mit den Listenpreisen der Klassen selbst), verknüpft über den Zeitpunkt des
   Intervalls. `lib/meter.js` schätzt per nichtnegativer Kleinster-Quadrate-
   Rechnung mit einem gesetzten Bootstrap auf den älteren vier Fünfteln der
   Blöcke, was der Plan je Klasse rechnet, berichtet jede Klasse gegen ihren
   eigenen Listenpreis, prüft erst ab 5 % Kostenanteil einer Klasse und beurteilt
   das zurückgehaltene Fünftel: die Messung muss es um ein Zehntel gewinnen, um zu
   übernehmen, und darf um ein Zehntel verlieren, bevor sie zurückgibt.
   Plan-Anteil, Restaufrufe und Pool-Parken folgen diesen Gewichten nur, solange
   die Messung das Fensterwachstum besser vorhersagt als das Listenpreis-Modell;
   sonst rechnet der Listenpreis, und der Status nennt Modell und Grund (siehe
   README, „Meter calibration"). `claudeMeterRouting: off` zeigt die Messung,
   lässt sie aber nicht steuern: jede Routing-Zahl bleibt am API-Listenpreis.
8. Die Antwort von Anthropic enthält ihre eigene Aufteilung jedes Cache-Schreibens
   auf 5m und 1h; der Provider liest sie (`cacheWriteSplit`) und reicht sie intern
   im `extra` der Nutzungsmeldung an die Statistik weiter, sodass die Messung 5m-
   und 1h-Schreiben nach dem bepreist, was die API wirklich geschrieben hat; der
   Usage-Chunk des Harness bleibt frei von der Aufteilung.

## Anbieter-Deskriptoren

`providers.d/*.yml` ist das deklarative Verzeichnis. Jede Datei nennt den Anbieter,
eine von vier Protokollfamilien, die Basis-URL, die Herkunft des Keys,
Modell-Metadaten und Chat-Eigenheiten. Deskriptoren enthalten keine Geheimnisse
und keinen Code; eine Datei gleicher ID in `$DSH_HOME/providers.d` ersetzt die
mitgelieferte.

Die Coding-Pläne (`zai-coding`, `zhipu-coding`) brauchen ein ausdrückliches
`hub.optIn`, weil ihre Bedingungen Drittanbieter-Clients einschränken.
Antigravity hat einen eigenen Schalter, `providers.antigravity.enabled`, weil sein
Preset eine eigene Richtlinie trägt.

## Cockpit-Seite und Slots

`client.js` ist ein Web-Modul, von `scripts/build-client.mjs` aus
`lib/cockpit/ui/*.js` gebaut, mit drei sichtbaren Teilen:

- Anbieter-Kacheln (Key-Status, Anmeldung, Doctor, Pausen zurücksetzen),
- die Pool-Kette und die Kontingent-Balken mit gelerntem Kurs („1 % ≈ $x
  Listenpreis · ≈ n Aufrufe übrig"), dazu die Wert-Karte mit Cache-Trefferquote
  und letztem Cache-Bruch,
- Chat-Slots: Modell-Label, Turn-Markierung unter der Antwort (mit Plan-Anteil)
  und der Kontingent-Hinweis (`shell.quota-notice`, mit Rückfall auf
  `conversation.session.panel.section` in neueren DSH-Versionen).

Die Seite fragt einen gemeinsamen Status-Schnappschuss ab, meldet, welche Slots
eingehängt sind, und rendert hinter einem Absturzschutz.

## Lokaler Zustand

| Datei | Inhalt |
|---|---|
| `$DSH_HOME/unthrottle-roi.json` | Aufrufe, Tokens, Listenpreis-Wert und Cache-Trefferquote je Anbieter und Monat |
| `$DSH_HOME/unthrottle-pool.json` | bedienendes Mitglied und letzte Ausweichversuche je Pool |
| `$DSH_HOME/unthrottle-plan-rates.json` | je Konto und Plan-Fenster: Zeitpunkt, Wachstum des Fensters und Listenpreis-Dollar je Intervall, Format 1 (14 Tage) |
| `$DSH_HOME/unthrottle-plan-features.json` | je Konto und Plan-Fenster: die Token-Klassen-Summen je Intervall zum Listen-Eingabepreis und zu den Listenpreisen der Klassen, dazu der Eingabepreis der dominierenden Familie, über den Zeitpunkt mit den Kursen verknüpft (14 Tage) |
| `$DSH_HOME/unthrottle-ledger.json` | eine Zeile je Aufruf über die Routen dieses Plugins: Konto, Modell, Client, Session- und Zweck-ID, Token-Klassen, Listenpreis-Wert und Fenster-Anteile, dazu die Abgleich-Zeilen (Wachstum laut Header gegen gebuchte Anteile) und je Konto-Fenster die letzte Ablesung und der letzte Reset; kein Prompt- oder Antworttext (30 Tage, höchstens 5.000 Zeilen) |
| `$DSH_HOME/unthrottle-client.json` | Slot-Meldungen der Seite (IDs, Theme-Hinweis, kein Text) |
| `$DSH_HOME/.credentials.yaml` | Grants (`unthrottle/<provider>`) und BYOK-Key-Refs |

## Twin (Offline-Replay)

`node bin/twin.mjs` (`dsh-unthrottle twin`) liest `$DSH_HOME/sessions` nur
lesend und dekodiert jede `session.v4.jsonl.zstd` Frame für Frame; kein
Modellaufruf, keine Netzwerkanfrage. `--until` ist der Snapshot-Zeitpunkt
(Standard: der Start des Laufs). Jede gemessene `assistant/message` wird zu
einer Anfrage mit Prompt (ungecachter Input + Cache-Read + Write), gemessenem
Cache-Read und -Write, den Bruch-Ereignissen seit der vorigen Anfrage
(Toolset-Wechsel, Compaction, Modellwechsel, geschrumpfter Prompt, Leerlauf) und
dem Digest ihres statischen Präfixes (Tool-Schemata plus System-Prompt);
Subagent-Sessions behalten Elternteil und Lebendfenster, und eine
Compaction-Zusammenfassung ist der Hintergrundaufruf, dessen Usage im Log steht.
`lib/twin/simulate.js` spielt diese Anfragen unter acht Strategien nach (P0
aktuell, P1 alle 1h, P2 alle 5m, P3 Retention beim Spawn, P4a/P4b frühere
Compaction, P5 eingefrorenes Toolset mit Tool-Vereinigung, P5b dasselbe
Einfrieren ohne diese Kosten) mit einem Cache-Eintrag je Konversation:
der Eintrag hält den cachebaren Prompt, ein lebender Eintrag liefert einen Read
des kürzeren Prompts, alles andere wird geschrieben, Brüche schreiben den Prompt
neu, und ungecachter Input wird mit dem Input-Gewicht bepreist, nie
geschrieben. Eine Lernhälfte der Sessions lernt das sitzungsübergreifende
statische Präfix, das eine erste Anfrage lesen kann, den nach einer Compaction
erhaltenen Anteil (eine Compaction ohne gemessenen Read zählt als null) und den
Anteil des eigenen Prompts, den ein Zusammenfassungsaufruf liest; ein
Hintergrundaufruf mit Zweck ist ein frischer Prompt. P4 zahlt den
Zusammenfassungsaufruf jeder simulierten Compaction mit diesem gemessenen
Anteil, P5 die Tool-Vereinigung (ein Proxy, ohne gelernte Präfixgröße eine
Obergrenze) und P5b nichts (die Untergrenze); der Bericht zeigt die
Tool-Strategie als Spanne P5b..P5 und empfiehlt sie nie. Jede Strategie trägt
ein Learn- und ein Holdout-Delta gegen P0, die
Tabelle rankt nach dem Holdout-Delta; eine Empfehlung verlangt eine Ersparnis
auf beiden Hälften von mindestens zwei Prozentpunkten auf der Holdout-Hälfte,
eine kalibrierte Holdout-Wiederholung und zwei nicht leere Hälften, sonst nennt
der Bericht den Grund. Über 5 % Abweichung bei Reads oder Writes druckt er die
Zahlen ohne Empfehlung und zeigt die Sensitivität der P4-Deltas gegenüber dem
Summary-Read-Anteil (0/1) und der P0-Kalibrierung gegenüber dem erhaltenen
Anteil (0/1); der Rest wird je Ursache und Herkunft ausgewiesen. `--weights live` gehört zur Full-Edition: sie bepreist die Wiederholung mit den Klassen-Vielfachen der Claude-Plan-Messung, und ein Build ohne diese Route hat keine Messung zu lesen; hier gelten die Listen-Multiplikatoren oder eine Gewichtsdatei.

## Tests und Releases

`npm test` führt die `node:test`-Suite aus (mehr als 1.000 Tests), `npm run
coverage` verlangt 90 % Zeilen und 84 % Zweige plus eigene Zweig-Untergrenzen für
Pool, Hub-Adapter und Grant-Speicher sowie 90 % Zeilen und 85 % Zweige für die
Meter-Kalibrierung und den 1h-Schreib-Zähler, und `npm run build:public` erzeugt die
öffentliche Ausgabe ohne Claude-Abo-Route und deren Identität; der Build schreibt
deren README um und verweigert eine Kopie, die noch das private
Installationsbeispiel, `link:`, `Claude Pro/Max` oder `verified end to end`
enthält. `scripts/typecheck.mjs` prüft jedes Modul gegen `tsconfig.json` mit
TypeScript 5.9.3 und den Node-Typen aus npx (CI führt es aus; `npm run
typecheck` verpackt es und weicht ohne Netz auf ein lokales TypeScript aus).
`scripts/ui-check.ps1` bedient die Seite in einer Wegwerf-Instanz von DSH mit
Fake-Anbietern und Fake-Anmeldeservern und schreibt Screenshots.

Releases werden von `main` getaggt; die Version in `package.json` und die
Konstante `VERSION` der Seite hält ein Test gleich.
