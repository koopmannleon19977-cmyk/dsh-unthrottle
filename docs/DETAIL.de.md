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
   (`pool.continuation`).
5. Aus den Plan-Headern und dem Listenpreis jedes Aufrufs lernt Unthrottle, was
   ein Prozent eines Plan-Fensters wert ist; bei Claude-Anfragen nennt es
   außerdem den Abschnitt, der den Prompt-Cache gebrochen hat, wenn eine Anfrage
   weniger liest, als die vorige geschrieben hat.
6. Das Turn-Protokoll hält Route, Mitglied, Ausweichversuche und den Plan-Anteil
   je Sitzung fest, für die Markierung unter der Antwort.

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
| `$DSH_HOME/unthrottle-plan-rates.json` | je Konto und Plan-Fenster: Zeitpunkt, Wachstum des Fensters und Listenpreis-Dollar je Intervall (14 Tage) |
| `$DSH_HOME/unthrottle-client.json` | Slot-Meldungen der Seite (IDs, Theme-Hinweis, kein Text) |
| `$DSH_HOME/.credentials.yaml` | Grants (`unthrottle/<provider>`) und BYOK-Key-Refs |

## Tests und Releases

`npm test` führt die `node:test`-Suite aus (mehr als 1.000 Tests), `npm run
coverage` verlangt 90 % Zeilen und 84 % Zweige plus eigene Zweig-Untergrenzen für
Pool, Hub-Adapter und Grant-Speicher, und `npm run build:public` erzeugt die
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
