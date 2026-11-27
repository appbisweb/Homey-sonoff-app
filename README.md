# Zonoff Thermostat – Homey-App für den SONOFF Thermostat Core (TP-WGZBA)

Kleine Homey-Pro-App, mit der sich Radar- und Displayeinstellungen des
SONOFF Thermostat Core (TP-WGZBA) setzen lassen – **ohne die Thermostate neu
anzulernen**. Die Geräte bleiben wie bisher über Homeys generischen
Zigbee-Treiber gekoppelt; Temperaturmessung und Sollwertregelung werden nicht
angefasst.

## Warum eine App?

Der Radarsensor wird über den herstellerspezifischen Zigbee-Cluster `0xFC11`
konfiguriert. Homeys Entwicklerschnittstelle (`ManagerZigbee`,
`READ_ATTRIBUTES` / `WRITE_ATTRIBUTES`) funktioniert nur für Cluster, die der
Homey-Kern kennt, und antwortet für `0xFC11` mit
`Cluster 64529 not found on endpoint 1`. Eine App kann dagegen rohe ZCL-Frames
an einen Zigbee-Knoten schicken.

## Einstellungen

| Einstellung (wie in Zigbee2MQTT) | Attribut | Typ | Werte |
|---|---|---|---|
| `radar_detection` | `0x6035` | BOOLEAN | an / aus |
| `radar_sensitivity` | `0x6020` | UINT8 | 0 = niedrig, 1 = mittel, 2 = hoch |
| `radar_do_not_disturb` | `0x6021` | BOOLEAN | an / aus |
| `radar_do_not_disturb_period` | `0x6022` | STRUCT (2 × UINT16, Minuten seit Mitternacht) | `HH:mm-HH:mm` |
| `active_brightness` | `0x6023` | UINT8 | 0–8 |
| `standby_brightness` | `0x6024` | UINT8 | 0–8 |

Alle Attribute liegen auf Endpunkt 1, Cluster `0xFC11`, ohne Herstellercode.
Quelle: [zigbee-herdsman-converters, `src/devices/sonoff.ts`](https://github.com/Koenkk/zigbee-herdsman-converters/blob/master/src/devices/sonoff.ts)
(Gerät `TP-WGZBA`, Cluster `customSonoffTpWgzba`).

## Bedienung

- **Homey-App → Mehr → Apps → Zonoff Thermostat → Einstellungen:** Liste aller
  gefundenen TP-WGZBA-Thermostate mit Radar an/aus, Empfindlichkeit,
  Nicht stören (inkl. Zeitraum) und Displayhelligkeit.
- **Flow-Aktion „Radar eines Thermostats einstellen“.**

## Grenzen

- **Kein Rücklesen.** Antworten des Geräts leitet Homey nur an den Treiber
  weiter, mit dem das Gerät gekoppelt ist. Die App zeigt deshalb, was zuletzt
  gesendet wurde, und prüft die Zustellung über Homeys Zigbee-Statistik
  (Frame bestätigt, Gerät hat geantwortet). Ob das Gerät den Wert inhaltlich
  übernommen hat, zeigt sich am Display.
- **Interne Schnittstelle.** Zum Senden wird derselbe Kanal benutzt, den
  `ZigBeeNode#sendFrame` im Homey-SDK intern verwendet
  (`homey.zigbee.__client`). Das ist nicht dokumentiert und kann sich mit einem
  Homey-Update ändern. Getestet mit Homey Pro mini, Firmware 13.5.5,
  Thermostat-Firmware 1.0.4.
- Nur für Homey Pro (lokale Plattform); Berechtigung `homey:manager:api` wird
  benötigt, um die gekoppelten Thermostate zu finden.

## Installation

```bash
npm install -g homey
homey login
homey select
npm install
homey app install
```

## Aufbau

- `lib/tpwgzba.js` – Clusterdefinition und ZCL-Frame-Encoder
- `app.js` – Gerätesuche, Senden, Zustellprüfung, Flow-Karte
- `api.js` – API für die Einstellungsseite
- `settings/index.html` – Einstellungsseite
