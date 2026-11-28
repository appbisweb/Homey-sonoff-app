# Zonoff Thermostat – Homey-App für den SONOFF Thermostat Core (TP-WGZBA)

Homey-Pro-App für den SONOFF Thermostat Core (TP-WGZBA):

- eigener Zigbee-Treiber (Temperatur, Sollwert) mit **Firmware-Update 1.0.5**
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

Alle Attribute liegen auf Endpunkt 1, Cluster `0xFC11`, ohne Herstellercode.
Quelle: [zigbee-herdsman-converters, `src/devices/sonoff.ts`](https://github.com/Koenkk/zigbee-herdsman-converters/blob/master/src/devices/sonoff.ts)
(Gerät `TP-WGZBA`, Cluster `customSonoffTpWgzba`).

## Bedienung

- **Homey-App → Mehr → Apps → Zonoff Thermostat → Zahnrad → Einstellungen:**
  Liste aller TP-WGZBA-Thermostate. Die Werte werden aus dem Gerät gelesen;
  nach dem Senden liest die App zurück und meldet, ob das Gerät sie übernommen
  hat.
- **Flow-Aktion „Radar eines Thermostats einstellen“.**
- **Firmware:** Gerät in Homey öffnen → Einstellungen → Firmware-Update.

## Firmware 1.0.5

Quelle: [zigpy-ota #377](https://github.com/zigpy/zigpy-ota/pull/377)
(`SN-TLSR8258-TP-01-v1.0.5.ota`, Herstellercode `0x1286`, Image-Typ `0x200E`,
Dateiversion `0x00001005`). Änderungen laut Einreichung:

- Sollwert fällt bei aktivem Wochenplan um Mitternacht nicht mehr auf 5 °C,
- verbesserte Temperaturkompensation: die gemeldete Temperatur springt beim
  Schalten des Heizrelais nicht mehr um 0,5–1,6 °C.

## Grenzen

- Thermostate, die noch mit Homeys generischem Zigbee-Treiber gekoppelt sind,
  können nur beschrieben, nicht gelesen werden (die App nutzt dafür denselben
  internen Kanal wie `ZigBeeNode#sendFrame`, `homey.zigbee.__client`), und
  bekommen kein Firmware-Update. Abhilfe: Gerät entfernen und über diese App
  neu hinzufügen.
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
- `lib/tpwgzba.js` – Wertprüfung und ZCL-Frame-Encoder (generisch gekoppelte Geräte)
- `app.js` – Gerätesuche, Lesen/Schreiben, Flow-Karte
- `api.js` – API für die Einstellungsseite
- `settings/index.html` – Einstellungsseite
