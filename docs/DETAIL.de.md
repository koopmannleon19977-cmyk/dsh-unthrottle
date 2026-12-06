# Unthrottle im Detail

![Unthrottle-Cockpit: Anbieter-Kacheln, Ausweichkette und Kontingent-Balken](preview.svg)

Unthrottle registriert seine LLM-Adapter an der Schnittstelle von DeepSeek
Harness und macht aus den Abos und API-Keys, die jemand schon bezahlt,
gewöhnliche Harness-Routen.

## Wie eine Anfrage läuft

1. DSH wählt die Route `anthropic`, `xai`, eine BYOK-Anbieter-ID oder `pool/<id>`.
2. Der Adapter löst die Zugangsdaten auf:
   - Abo-Routen nutzen den Grant `unthrottle/<provider>` in
     `$DSH_HOME/.credentials.yaml`, kurz vor Ablauf unter der Sperre der Harness
     erneuert; eine Consumer-Plan-Route (ein Deskriptor mit `policy: consumer-oauth`) registriert sich nur, wenn `compliance.acknowledged` in der Zeile ihren Anbieter nennt (README, Limits);
   - BYOK-Routen lesen den Ref aus `auth.env` des Deskriptors aus demselben
     Speicher, danach aus der Prozessumgebung.
3. Das Anbieter-Modul baut die Anfrage (Messages, Responses, Chat Completions oder
   Gemini contents), streamt sie und liefert das Chunk-Vokabular der Harness.
   Verbrauch und Ratenlimit-Header speisen das Cockpit, ohne Prompt-Text zu
   protokollieren.
4. Eine `pool`-Route geht ihre Mitglieder in der Reihenfolge durch, die die
   `routing`-Regel des Pools rankt (standardmäßig `balanced`), bindet eine
   Sitzung an das Mitglied, das zuletzt geantwortet hat, und weicht bei Auth-,
   Ratenlimit-, Transportfehlern und ausbleibendem ersten Chunk aus. Bricht eine Antwort ab, nachdem sie begonnen hat, geht es weiter:
   vollständige Tool-Calls beenden den Schritt, sonst setzt das nächste bereite
   Mitglied den gezeigten Text fort (`pool.continuation`). `pool.rescue` grenzt
   das ein (`tools`: nur ein Abbruch mitten im JSON eines Tool-Calls; `metered`: braucht einen Preis für das erneute Senden des Prompts als Anteil eines Plan-Fensters, den dieser Build nie hat, daher läuft die Rettung wie bei `always`). Bricht der Strom mitten im JSON eines einzelnen
   offenen Tool-Calls ab, wird der Call vervollständigt (`pool.halfJson`,
   standardmäßig nur für Lese-Tools): geschlossen, wenn die Argumente schon zum
   Schema passen, sonst vom nächsten Mitglied in einer kurzen Anfrage neu
   erzeugt, die jedes vollständige Feld behalten muss; erst dann endet der
   Schritt mit dem ganzen Call. Ein Turn hält fest, wie eine Rettung ausging, und jeder gescheiterte Versuch, der Kontingent verbraucht hat, ist eine
   eigene Ledger-Zeile. Von einem Anbieter
   signiertes Thinking schickt die Failover-Reihe zuerst zu den Mitgliedern,
   die es wiederverwenden können (`reasoningDrop` markiert einen
   Turn ohne es). Eine angekündigte Anbieter-Störung (`statusFeeds`,
   standardmäßig aus) sortiert nur die Mitglieder innerhalb einer Gruppe um;
   ein API-Mitglied an seinem Monatslimit bleibt hinten, eine Sitzung an einem Mitglied, das die Störung nennt, wechselt zu einem Mitglied, das die Meldung milder oder gar nicht nennt; sie bleibt, wenn kein anderes Mitglied milder genannt ist (ein Pool aus einem Mitglied, oder alle gleich schwer genannt) oder wenn die erste Wahl das Thinking der Unterhaltung nicht wiederverwenden kann, und ein echter Fehler weicht weiter aus.
5. Das Turn-Protokoll hält Route, Mitglied und Ausweichversuche je Sitzung fest, für die Markierung unter der Antwort.

## Anbieter-Deskriptoren

`providers.d/*.yml` ist das deklarative Verzeichnis. Jede Datei nennt den Anbieter,
eine von vier Protokollfamilien, die Basis-URL, die Herkunft des Keys,
Modell-Metadaten und Chat-Eigenheiten. Deskriptoren enthalten keine Geheimnisse
und keinen Code; eine gültige Datei gleicher ID in `$DSH_HOME/providers.d` ersetzt die
mitgelieferte; eine ungültige wird mit einem Fehler verworfen, und die
mitgelieferte bleibt.

Die Coding-Pläne (`zai-coding`, `zhipu-coding`) brauchen ein ausdrückliches
`hub.optIn`, weil ihre Bedingungen den Plan nur in den Werkzeugen erlauben, die
sie nennen. Antigravity hat einen eigenen Schalter,
`providers.antigravity.enabled`, weil sein Preset eine eigene Richtlinie trägt.

## Cockpit-Seite und Slots

`client.js` ist ein Web-Modul, von `scripts/build-client.mjs` aus
`lib/cockpit/ui/*.js` gebaut, mit drei sichtbaren Teilen:

- Anbieter-Kacheln (Status, Key-Herkunft, Anmeldung, Verbindungstest), dazu die
  Schaltflächen „Neu prüfen" und „Pausen löschen" der Seite,
- die Pool-Kette und die Kontingent-Balken, dazu die Wert-Karte mit Cache-Trefferquote
  und letztem Cache-Bruch,
- Chat-Slots: Modell-Label, Turn-Markierung unter der Antwort und der Kontingent-Hinweis (`shell.quota-notice`, mit Rückfall auf
  `conversation.session.panel.section` in neueren DSH-Versionen).

Die Seite fragt einen gemeinsamen Status-Schnappschuss ab, meldet, welche Slots
eingehängt sind, und rendert hinter einem Absturzschutz.

## Lokaler Zustand

| Datei | Inhalt |
|---|---|
| `$DSH_HOME/unthrottle-roi.json` | Aufrufe, Tokens, Listenpreis-Wert und Cache-Trefferquote je Anbieter und Monat (6 Monate) |
| `$DSH_HOME/unthrottle-pool.json` | bedienendes Mitglied und letzte Ausweichversuche je Pool |
| `$DSH_HOME/unthrottle-ledger.json` | eine Zeile je Aufruf über die Routen dieses Plugins: Konto, Modell, Client, Session- und Zweck-ID, Token-Klassen, Listenpreis-Wert, dazu die Abgleich-Zeilen (Wachstum eines Fensters zwischen zwei Ablesungen) und je Konto-Fenster die letzte Ablesung und der letzte Reset; kein Prompt- oder Antworttext (30 Tage, höchstens 5.000 Zeilen) |
| `$DSH_HOME/unthrottle-client.json` | Slot-Meldungen der Seite (IDs, Theme-Hinweis, kein Text) |
| `$DSH_HOME/unthrottle-accounts.json` | die benannten Konten je Anbieter, ihre Labels und der aktive Slot |
| `$DSH_HOME/unthrottle-openai-registrations.json` | die ChatGPT-Client- und Host-IDs, die eine Anmeldung ausgegeben hat, für die nächste Anmeldung wiederverwendet (Kennungen, keine Geheimnisse) |
| `$DSH_HOME/unthrottle-serve.json` | der Serve-Key, mit Modus 0600 geschrieben, nie in `.credentials.yaml` |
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
Anteil (0/1); der Rest wird je Ursache und Herkunft ausgewiesen. `--weights live` gehört zur Full-Edition: sie bepreist die Wiederholung mit den Klassen-Vielfachen, die ihre Plan-Messung gelernt hat, und ein Build ohne diese Route hat keine Messung zu lesen; hier gelten die Listen-Multiplikatoren oder eine Gewichtsdatei.

## Serve (Loopback-Endpunkte)

`node bin/serve.mjs` (`dsh-unthrottle serve`) legt die Hub-Routen und die Pools
hinter Loopback-Endpunkte im Format der Anthropic-Messages-, der
OpenAI-Chat-Completions- und der OpenAI-Responses-API, sodass ein lokaler Client
dasselbe Ausweichen und Fortsetzen mitten im Strom durchläuft wie die Harness.
Routen, die die Bestätigung für Consumer-Pläne brauchen (`consumer-oauth`),
bleiben draußen, und `tool_choice`, `metadata` und Thinking-Signaturen gehen
nicht durch (README, Serve). Der Server bindet `127.0.0.1`, solange `--host`
und `--allow-remote` nichts anderes sagen, liest seinen Key aus
`$DSH_HOME/unthrottle-serve.json` und bucht jeden Aufruf im Plan-Ledger als
`serve:messages`, `serve:openai` oder `serve:responses`. Die README, „Serve",
nennt die Endpunkte, die Client-Rezepte und die bekannten Grenzen.

## Tests und Releases

Der Fortsetzungsvertrag ist ausführbar: `dsh-unthrottle conformance --self`
beurteilt die sechs Invarianten (`docs/continuation-conformance.md`) auf dem
mitgelieferten Bench (`dsh-unthrottle bench continuation` fährt den Bench
allein), `--proxy --upstream <url>` schneidet einen echten Anbieter-Strom an
einem benannten Punkt und `--check <stream.jsonl>` beurteilt eine Aufzeichnung;
das Kommando endet mit 1 bei einer verletzten Invariante und mit 2 bei einem
Nutzungsfehler.

Die Testsuite, die Coverage-Prüfung, die Typprüfung und die UI-Prüfung gehören zum Repository, aus dem dieses Paket gebaut wird; keine davon liegt diesem Paket bei.

Releases werden von `main` getaggt; die Version in `package.json` und die
Konstante `VERSION` der Seite hält ein Test gleich.
