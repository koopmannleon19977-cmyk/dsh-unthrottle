# Continuation-Konformität

Dieses Dokument legt fest, was ein Router einhalten muss, wenn der Stream eines
Anbieters mitten in der Antwort abreißt und der Router den Zug auf einem anderen
Anbieter fortsetzt. Die Messlatte ist die Sicht des Clients: Er sieht einen
einzigen Stream und darf nicht merken, dass ein Anbieter ausgefallen ist.

Der Vertrag gilt für jeden Router. `unthrottle` prüft ihn mit dem Befehl
`dsh-unthrottle conformance`; die Messungen der Bench stehen im README unter
"Continuation bench proof".

## Die sieben Schnittpunkte

Ein Schnitt ist ein Transportabbruch des Anbieters nach Ausgabe, ohne Endereignis.
Die Bench schneidet jeden der folgenden Punkte; der Proxy-Modus kann denselben
Punkt gegen einen echten Anbieter setzen.

| Schnittpunkt | Wo der Schnitt fällt | Was der Client schon gesehen hat |
|---|---|---|
| `before-first-byte` | bevor ein Byte der Antwort ankommt | nichts |
| `mid-thinking` | im Denkblock | einen Teil des Denkens, keinen Text |
| `mid-text` | im sichtbaren Text | Denken und einen Teil des Textes |
| `mid-tool-json` | im JSON des ersten Werkzeugaufrufs | Text, aber keinen vollständigen Aufruf |
| `after-tool-call` | nach dem vollständigen ersten Aufruf | Text und den ganzen Aufruf |
| `mid-second-tool` | im JSON des zweiten Aufrufs | den ersten Aufruf ganz, den zweiten nicht |
| `two-cuts` | zweimal hintereinander im Text | Text, dann nach der Fortsetzung noch einmal ein Schnitt |

Im Proxy-Modus gilt je Punkt: `mid-thinking` und `mid-text` schneiden nach dem
Frame, das die gewählte Zeichenzahl erreicht (Voreinstellung 12);
`mid-tool-json` und `mid-second-tool` nach dem Frame, das das JSON des ersten
beziehungsweise zweiten Aufrufs auf mindestens `toolChars` Zeichen bringt
(Voreinstellung 8); `after-tool-call` nach dem ersten vollständigen Aufruf, im
OpenAI-Chat-Format direkt vor dem Frame, der den nächsten Aufruf öffnet oder den
Abschluss meldet; `before-first-byte` sobald der Anbieter antwortet, ohne dass
ein Byte weitergeleitet wird; `two-cuts` schneidet die ersten zwei Anfragen im
Text und reicht die weiteren durch. Ein Stream, der den Punkt nie erreicht,
läuft vollständig durch.

## Die Invarianten

Jede Invariante gilt für den Stream, der beim Client ankommt.

| Id | Invariante | Gilt, wenn |
|---|---|---|
| `valid-stream` | Ein gültiger Client-Stream | genau ein `finish` am Ende, kein Fehlerabschluss, keine Ausnahme, kein Block bleibt offen, nach dem Abschluss kommt nichts mehr |
| `no-duplicate` | Keine doppelt sichtbaren Zeichen | die Fortsetzung wiederholt nichts, was der Client schon gesehen hat; kein Aufruf erscheint zweimal |
| `no-missing` | Keine fehlenden Zeichen | der sichtbare Text ist vollständig; ein Aufruf fehlt nur, wenn der Schritt mit ganzen Aufrufen endet und das Modell ihn im nächsten Schritt neu stellt |
| `whole-tool-calls` | Kein halber Werkzeugaufruf | jeder Aufruf erreicht den Client ganz, mit Argumenten, die ein JSON-Objekt sind |
| `no-reasoning-leak` | Kein Denk-Leck | das Denken eines abgebrochenen oder fortsetzenden Anbieters taucht nicht nach sichtbarer Ausgabe auf und stammt nicht von mehr als einem Anbieter |
| `serving-usage` | Verbrauch vom bedienenden Anbieter | höchstens ein `usage`-Chunk, vor dem Abschluss, mit den Zahlen des Anbieters, der den Zug beendet hat; der Verbrauch des abgebrochenen Anbieters erscheint nicht |

Zwei Randfälle sind gewollt. Endet der Zug, weil der erste Anbieter vor dem
Schnitt schon einen ganzen Aufruf geliefert hat (`after-tool-call`,
`mid-second-tool` mit Messages-Anbieter zuerst), gibt es keinen bedienenden
Anbieter der Stream trägt den Verbrauch des geschnittenen Mitglieds, und `serving-usage`
vergleicht ihn im Self-Modus mit dessen Aufzeichnung.
Ein Schritt, der mit ganzen Aufrufen endet, lässt die übrigen Aufrufe des
Modells für den nächsten Schritt: das ist aufgeschoben, nicht fehlend.

## Pass/Fail

| Ergebnis einer Invariante | Bedeutung |
|---|---|
| `pass` | in allen beurteilten Läufen gehalten |
| `fail` | in mindestens einem Lauf verletzt; der Bericht nennt den ersten Fall |
| `skipped` | in keinem Lauf beurteilbar (zum Beispiel `no-missing` ohne Referenzantwort) |

Der Bericht besteht (`passed: true`), wenn keine Invariante `fail` ist und
mindestens ein Lauf beurteilt wurde. `skipped` ist kein Bestehen einer Invariante,
verhindert aber das Bestehen des Berichts nicht; ein Leser sieht es in der Tabelle.

Wie sicher die Messung ist, hängt vom Modus ab:

| Invariante | `--self` (mit Referenzantwort) | `--check` (nur der Stream) |
|---|---|---|
| `valid-stream` | gemessen | gemessen |
| `no-duplicate` | Zeichenabstand zur Referenz; Aufrufe gegen die Referenz | Heuristik: ein Textstück von mindestens 16 Zeichen mit mindestens 4 verschiedenen Zeichen wiederholt sich unmittelbar; doppelte Aufruf-Ids |
| `no-missing` | Zeichenabstand und Aufrufe gegen die Referenz | nicht beurteilt (`skipped`) |
| `whole-tool-calls` | gemessen | gemessen |
| `no-reasoning-leak` | Denken nach sichtbarer Ausgabe; Denken mehrerer Mitglieder an ihren Markierungen | Denken nach sichtbarer Ausgabe |
| `serving-usage` | Zahlen gegen die Anfrage des bedienenden Fakes | höchstens ein `usage`-Chunk vor dem Abschluss |

## Der JSON-Bericht

`--json <datei>` schreibt genau diese Form:

```json
{
  "version": 1,
  "target": "self",
  "seeds": 5,
  "cutPoints": [{ "name": "mid-text", "runs": 20, "failed": 0 }],
  "invariants": {
    "valid-stream": { "status": "pass", "runs": 140, "failed": 0 },
    "no-duplicate": { "status": "pass", "runs": 140, "failed": 0 }
  },
  "passed": true
}
```

- `version`: das Format des Berichts, derzeit `1`.
- `target`: `self`, oder `check:<dateiname>` bei einem aufgezeichneten Stream.
- `seeds`: Seeds je Schnittpunkt und Mitgliederpaar im Self-Lauf, sonst `null`.
- `cutPoints`: je Schnittpunkt die beurteilten Läufe und wie viele davon mindestens
  eine Invariante verletzt haben. Ein aufgezeichneter Stream steht als `recorded`.
- `invariants`: je Id `status`, die Zahl der beurteilten Läufe und der
  verletzten; bei `fail` zusätzlich `example` mit `run` (Id des Laufs) und
  `detail` (Zahlen, nie Antworttext).
- `passed`: das Gesamtergebnis wie oben.

## Ausführen

### Self-Modus

```powershell
dsh-unthrottle conformance --self [--seeds 5] [--json bericht.json]
```

Der Befehl startet die loopback-Fakes der Bench, lässt die Anfrage durch den
echten Hub-Adapter, den Failover-Pool und die Protokoll-Parser laufen und schneidet
jeden der sieben Punkte für vier Mitgliederpaare über beide Wire-Formate. Alle drei
Arme laufen (`unthrottle`, `plain-failover`, `text-only`); die Invarianten werden auf
dem Produktionspfad geprüft, dem Arm `unthrottle`. Die anderen beiden Arme stehen
nur als Gegenprobe in der Zeile `completed turns`. Es werden kein Modell und kein
Netz benutzt.

### Proxy-Modus

```powershell
dsh-unthrottle conformance --proxy --upstream https://api.example.com/v1 --cut mid-tool-json
```

Der Befehl startet einen Proxy auf einem Loopback-Port und druckt dessen URL. Der
Betreiber stellt die Basis-URL genau eines Pool-Mitglieds auf diese URL (sie ersetzt
die Basis-URL des Anbieters samt `/v1`). Der Proxy leitet jede Anfrage an den echten
Anbieter weiter, gibt Status und Header zurück und reicht den Auth-Header des
Mitglieds durch; `--key` ersetzt die Anmeldung, `--model` die Modell-Id. Im Stream
zerstört er am gewählten Punkt den Socket zum Anbieter und den zum Mitglied. Der
Pool sieht einen Transportabbruch dieses Mitglieds und muss auf das nächste
Mitglied ausweichen.

Der Proxy bindet nur Loopback, lehnt jede andere Adresse und fremde Host-Header ab,
liest SSE im Anthropic-Messages- und im OpenAI-Chat-Format und speichert weder
Prompt noch Antworttext; übrig bleiben nur Zähler. Antworten, die kein Stream sind
(Fehlerkörper, Modelllisten), laufen unverändert durch. Der Anbieter darf entfernt
sein. Der Proxy beurteilt nichts: den Client-Stream zeichnet der Betreiber auf und
prüft ihn im Check-Modus.

### Check-Modus

```powershell
dsh-unthrottle conformance --check stream.jsonl [--json bericht.json]
```

Die Datei enthält den Client-Stream, ein Chunk-Objekt je Zeile: `text-delta` und
`reasoning-delta` (mit `text`), `block-start` (mit `blockType`: `text`,
`reasoning` oder `tool-call`), `block-end` (mit `block`, bei einem Aufruf
`{ type: "tool-call", id, name, arguments }` mit den Argumenten als JSON-Text),
`usage` (mit `usage`) und `finish` (mit `reason.kind`). Das sind die Chunks, die
`HubAdapter.stream` liefert; eine Schleife, die jeden Chunk als eine JSON-Zeile
schreibt, genügt zum Aufzeichnen. Eine Zeile, die kein JSON ist, ist ein Aufruffehler
(Exit 2) und wird mit ihrer Nummer genannt, nie mit ihrem Inhalt.

### Exit-Codes

| Code | Bedeutung |
|---|---|
| 0 | alle Invarianten gehalten (`passed: true`), oder der Proxy wurde regulär beendet |
| 1 | eine Invariante verletzt, oder der Lauf selbst ist gescheitert |
| 2 | Aufruffehler: unbekannte oder unpassende Flags, ungültige URL, unlesbare Aufzeichnung, nicht schreibbare `--json`-Datei |

## Grenzen

- Die Fakes der Bench sind kooperative Modelle: Sie setzen dort fort, wo der Schnitt
  war, und wiederholen manchmal ein Stück. Der Self-Modus misst die Mechanik des
  Routers, nicht, wie gut ein echtes Modell fortsetzt.
- Der Proxy-Modus schneidet nur das Bein, das über ihn läuft. Dass der Pool das
  nächste Mitglied wählt und der Client-Stream dabei sauber bleibt, zeigt erst die
  aufgezeichnete Ausgabe im Check-Modus.
- Ohne Referenzantwort beurteilt der Check-Modus nur, was der Stream selbst zeigt.
  Die Heuristik gegen Doppelungen erkennt eine unmittelbare Wiederholung ab 16
  Zeichen und prüft die ersten 200000 Zeichen des Textes; eine Wiederholung, die
  länger als die halbe Textlänge ist, bleibt unerkannt. Ein Aufruf, der zweimal
  mit denselben Argumenten erscheint, wird auch unter zwei Kennungen erkannt.
- Ein salvaged Zug (Abschluss `tool-calls` mit ganzen Aufrufen) trägt den Verbrauch
  des geschnittenen Mitglieds; der Check vergleicht ihn mit dessen Aufzeichnung
  im Self-Modus und prüft im Check-Modus nur, dass höchstens ein `usage`-Chunk
  vor dem Abschluss liegt.
