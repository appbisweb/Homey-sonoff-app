# SONOFF Thermostat – Homey-App für den SONOFF Thermostat Core (TP-WGZBA)

Homey-Pro-App für den SONOFF Thermostat Core (TP-WGZBA):

- eigener Zigbee-Treiber (Temperatur, Sollwert) mit **Firmware-Update 1.0.8**
  über Homeys Zigbee-OTA,
- Radar-, Display- und Regeleinstellungen (Hysterese) aus dem
  herstellerspezifischen Cluster `0xFC11` – lesbar und schreibbar.

## Warum eine App?

Homeys generischer Zigbee-Treiber kennt weder den Cluster `0xFC11` noch bietet
er Firmware-Updates an: Homey installiert Zigbee-Firmware nur für Geräte, die
mit dem Treiber einer App gekoppelt sind, die die Firmware mitliefert
(`drivers/tp-wgzba/driver.firmware.compose.json`).

## Einstellungen

| Einstellung (wie in Zigbee2MQTT) | Attribut | Typ | Werte |
|---|---|---|---|
| `radar_detection` | `0x6035` | BOOLEAN | an / aus |
| `radar_sensitivity` | `0x6020` | UINT8 | 0 = niedrig, 1 = mittel, 2 = hoch |
| `radar_do_not_disturb` | `0x6021` | BOOLEAN | an / aus |
| `radar_do_not_disturb_period` | `0x6022` | STRUCT (2 × UINT16, Minuten seit Mitternacht) | `HH:mm-HH:mm` |
| `active_brightness` | `0x6023` | UINT8 | 0–8 |
| `standby_brightness` | `0x6024` | UINT8 | 0–8 |
| `hysteresis_low` / `hysteresis_high` | `0x601F` | STRUCT (2 × INT16, 1/100 °C) | Start −2,6…−0,2 °C, Stopp 0…+2,6 °C relativ zum Sollwert |
| `open_window` | `0x6000` | BOOLEAN | Fenstererkennung an / aus |
| `open_window_detected` (nur lesen) | `0x6030` | ARRAY (UINT8) | `[0x00, Länge, Zustand]`, Zustand 1 = offenes Fenster erkannt |

Alle Attribute liegen auf Endpunkt 1, Cluster `0xFC11`, ohne Herstellercode.
Quelle: [zigbee-herdsman-converters, `src/devices/sonoff.ts`](https://github.com/Koenkk/zigbee-herdsman-converters/blob/master/src/devices/sonoff.ts)
(Gerät `TP-WGZBA`, Cluster `customSonoffTpWgzba`).

## Bedienung

**Am Gerät in Homey** (Gerät öffnen → Zahnrad → Erweiterte Einstellungen):

- **Kachel in Homey / Statusanzeige:** Soll- und Ist-Temperatur, nur Ist, nur
  Soll – jeweils mit 🔥, solange das Thermostat heizt – oder Homeys
  Standardanzeige für Thermostate (Pfeil). Homey gibt die Anzeige der
  Geräteklasse „Thermostat“ fest vor; für die eigenen Varianten führt die App
  das Gerät deshalb als „Heizgerät“ und zeigt den Text der Fähigkeit
  „Status (Soll, Ist, Heizen)“.
- **Radar und Display:** Radar an/aus, Empfindlichkeit, Nicht stören mit
  Zeitraum (Auswahl in Viertelstunden; die App-Einstellungen bieten eine
  minutengenaue Uhrzeit-Auswahl), Helligkeit aktiv/Standby. Der Zeitraum
  richtet sich nach der Uhr des Thermostats; die App beantwortet dafür seine
  Zeitabfragen (Zigbee-Cluster Time `0x000A`, etwa alle zwei Minuten) mit der
  Ortszeit des Homey einschließlich Sommerzeit.
- **Heizregelung:** Start- und Stopp-Schwelle relativ zum Sollwert,
  Fenstererkennung an/aus. Mit Fenstererkennung stoppt das Thermostat das
  Heizen und zeigt „OP“, wenn die Raumtemperatur beim Heizen in 5 Minuten um
  mehr als 1,5 °C fällt; ein langsameres Abkühlen erkennt es nicht.
- **Fenster-Stopp beenden nach:** Laut SONOFF-Handbuch endet der Stopp nur,
  wenn der Sollwert oder Modus geändert wird, es in 5 Minuten um mehr als
  1,5 °C wärmer wird oder ein direkt verknüpfter Fenstersensor „geschlossen“
  meldet. Mit einer Fußbodenheizung bleibt das Heizen deshalb unter Umständen
  viele Stunden blockiert. Die App beendet den Stopp nach der eingestellten
  Zeit (Standard 1 Stunde): Sie schaltet die Fenstererkennung aus und wieder
  ein; reicht das nicht, senkt sie den Sollwert für etwa drei Sekunden um
  0,5 °C und stellt ihn zurück. Das Ergebnis steht in der Homey-Zeitleiste.
- **Firmware:** installierte Version mit Datum, Hinweis auf Updates.

Die Werte werden aus dem Thermostat gelesen (beim Start und alle 30 Minuten);
Änderungen gelten erst als gespeichert, wenn das Gerät sie zurückmeldet.

**Im Gerät sichtbar:** Sensoren „Heizt“ und „Fenster offen erkannt“ (mit
Verlauf in Insights) sowie die Flow-Karten „Das Heizen wurde
gestartet/beendet“, „Heizt gerade“, „Ein offenes Fenster wurde erkannt“, „Der
Fenster-Stopp wurde beendet“ und „Offenes Fenster ist erkannt“. Solange der
Fenster-Stopp aktiv ist, zeigt die Kachel 🪟 statt 🔥. Der Fensterstatus kommt
als Meldung vom Thermostat; heizt es wieder, gilt der Stopp als beendet.

**In den App-Einstellungen** (Mehr → Apps → SONOFF Thermostat → Zahnrad):
alle Thermostate auf einer Seite, Firmware-Prüfung und -Installation.

**Flow-Aktion** „Radar eines Thermostats einstellen“.

## Firmware

Die Einstellungsseite zeigt die in der App enthaltene Firmware (Version, Stand,
Changelog), den installierten Stand jedes Thermostats und sucht einmal täglich
(und auf Knopfdruck) im öffentlichen
[Zigbee-OTA-Index](https://github.com/Koenkk/zigbee-OTA) nach neueren Versionen.

- **Installieren:** Knopf „Firmware … installieren“ am jeweiligen Thermostat.
  Homey überträgt die Firmware per Zigbee-OTA (10–20 Minuten); die App zeigt
  den Fortschritt und prüft danach die vom Gerät gemeldete Version. Updates
  laufen nacheinander.
- **API-Schlüssel:** Apps dürfen den Firmware-Stand lesen, aber weder ein
  Update starten noch die Statusanzeige einer Gerätekachel setzen. Dafür
  braucht die App einen Homey-API-Schlüssel (my.homey.app → Einstellungen →
  API-Schlüssel) mit den Rechten „Updates“ und „Geräte“, der in den
  App-Einstellungen hinterlegt wird.
  Ohne Schlüssel bleibt der Weg über Homey: Gerät → Einstellungen →
  Firmware-Update.
- **Neue Firmware-Version einspielen:** Homey installiert nur Firmware, die in
  der App enthalten ist. Meldet die App eine neuere veröffentlichte Version:

  ```bash
  npm run firmware:update   # lädt das Image, prüft Größe, SHA-512 und OTA-Header
  homey app install
  ```

Nach dem Update vergleicht die App Regelschwellen, Fenstererkennung, Radar- und
Displayeinstellungen mit den Werten davor und schreibt abweichende zurück.

Enthalten ist 1.0.8 (Quelle
[zigbee-OTA #1416](https://github.com/Koenkk/zigbee-OTA/pull/1416),
`SN-TLSR8258-TP-01-v1.0.8.ota`, Herstellercode `0x1286`, Image-Typ `0x200E`):

- meldet Änderungen der Raumtemperatur ab 0,1 °C,
- Display zeigt wahlweise Raum- oder Solltemperatur (Mitteltaste zweimal drücken),
- Festsitzschutz für Ventile, Urlaubsmodus (beides in der App nicht einstellbar),
- keine Sprünge mehr bei den Messwerten des externen NTC-Fühlers.

An der Fenstererkennung ändert 1.0.8 laut Änderungsliste nichts.

Weiterhin enthalten ist 1.0.5 (Stand 12.10.2026, Quelle
[zigpy-ota #377](https://github.com/zigpy/zigpy-ota/pull/377),
`SN-TLSR8258-TP-01-v1.0.5.ota`, Herstellercode `0x1286`, Image-Typ `0x200E`):

- Sollwert fällt bei aktivem Wochenplan um Mitternacht nicht mehr auf 5 °C,
- verbesserte Temperaturkompensation: die gemeldete Temperatur springt beim
  Schalten des Heizrelais nicht mehr um 0,5–1,6 °C.

## Neue Thermostate

Über **Geräte → + → SONOFF Thermostat** hinzufügen (nicht als allgemeines
Zigbee-Gerät). Ab Werk heizt das Thermostat bis 2 °C über den Sollwert
(Schwellen −2 / +2 °C). Beim ersten Anlernen meldet die App das in der
Homey-Zeitleiste, ebenso ein anstehendes Firmware-Update. Ist in den
App-Einstellungen „Empfohlene Regelschwellen automatisch setzen“ aktiviert,
stellt sie stattdessen Start −0,4 °C / Stopp +0,0 °C ein (passend für träge
Fußbodenheizungen) und meldet, ob das geklappt hat.

**Achtung:** Die App nicht deinstallieren und nicht mit `homey app run`
starten – dabei können die gekoppelten Thermostate aus Homey entfernt werden.
Aktualisieren immer mit `homey app install`.

## Grenzen

- Thermostate, die noch mit Homeys generischem Zigbee-Treiber gekoppelt sind,
  werden in den App-Einstellungen nur aufgelistet. Einstellen und
  Firmware-Update gehen erst, wenn das Gerät entfernt und über diese App neu
  hinzugefügt wurde.
- Nur für Homey Pro (lokale Plattform); Berechtigung `homey:manager:api` wird
  benötigt, um die Thermostate zu finden. Getestet mit Homey Pro mini,
  Firmware 13.5.5.

## Installation

```bash
npm install -g homey
homey login
homey select
npm install
homey app install
```

## Aufbau

- `drivers/tp-wgzba/` – Zigbee-Treiber, Firmware-Paket
- `lib/SonoffTpWgzbaCluster.js` – Cluster `0xFC11` für `zigbee-clusters`
- `lib/TimeServer.js` – beantwortet die Zeitabfragen der Thermostate
- `lib/tpwgzba.js` – gemeinsame Konstanten und Wertprüfung
- `lib/firmware.js`, `lib/FirmwareManager.js` – Firmware-Stand, Online-Prüfung, Installation
- `scripts/update-firmware.js` – neue Firmware-Version in die App aufnehmen
- `app.js` – Gerätesuche, Lesen/Schreiben, Flow-Karte
- `api.js` – API für die Einstellungsseite
- `settings/index.html` – Einstellungsseite

## Lizenz und Hinweise

Der Quellcode steht unter der [MIT-Lizenz](LICENSE). Nicht von der Lizenz
erfasst (siehe [NOTICE](NOTICE)) sind die Firmware-Datei (SONOFF, unverändert aus den öffentlichen
Zigbee-OTA-Verzeichnissen übernommen) und das Produktfoto (© SONOFF).

Dies ist ein privates Projekt ohne Verbindung zu SONOFF oder Athom. Benutzung
auf eigene Gefahr: Die App schreibt Regelparameter und Firmware auf
Heizungsthermostate. Pull Requests sind deaktiviert.
