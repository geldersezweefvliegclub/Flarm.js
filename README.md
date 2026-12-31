# Flarm.js

Flarm.js ontvangt live posities van zweefvliegtuigen via het OGN/APRS-netwerk (Flarm),
leidt daaruit per vliegtuig de vluchtstatus af (opstijgen, vliegen, circuit, landen, geland),
en houdt de startlijst van Helios (de start administratiesoftware) automatisch
up-to-date: starttijd, landingstijd, startmethode (lier/sleep/zelfstart) en sleephoogte.
Daarnaast stuurt de applicatie live updates naar een front-end ("Pegasus") via websockets.

De applicatie is gebouwd op [NestJS](https://nestjs.com/) en is volledig event-driven: de
verschillende onderdelen praten niet rechtstreeks met elkaar, maar via events op de
NestJS `EventEmitter2` event-bus. Zie [Events](#events) hieronder voor het overzicht.

De volledige beschrijving staat in de [handleiding van Helios.js, 10.4](https://geldersezweefvliegclub.github.io/Helios.js/500-flarm.html).

## Inhoudsopgave

- [Wat doet Flarm.js](#wat-doet-flarmjs)
- [Architectuur](#architectuur)
- [Beginnen: de ontwikkelomgeving](#beginnen-de-ontwikkelomgeving)
- [Inloggen met een sleutel](#inloggen-met-een-sleutel)
- [Docker](#docker)
- [Configuratie](#configuratie)
- [Events](#events)
- [Dataflow (samenvatting)](#dataflow-samenvatting)
- [Logging en data-opname](#logging-en-data-opname)

## Wat doet Flarm.js

- **Starts en landingen** automatisch invullen in de startlijst, met de startmethode en de sleephoogte.
- **Vliegtuigen aanmelden** zodra ze op het vliegveld gezien worden.
- **Live posities en status** doorgeven aan Pegasus, via een websocket.

De gebruiker kan alles in Pegasus nog zelf aanpassen. Valt Flarm.js uit, dan vult de starttoren de tijden met de hand in.

## Architectuur

| Module (`src/...`) | Verantwoordelijkheid |
|---|---|
| `flarm-ogn/` | Verbinding met de APRS/OGN-server, parsen van Flarm-berichten, Kalman-filtering per vliegtuig, en (optioneel) een simulator die eerder opgenomen sessies afspeelt. Zie `flarm-ogn.service.ts`. |
| `processing/` | De kern van de applicatie: de statusmachine die per vliegtuig bepaalt of het aan het opstijgen/vliegen/landen is (`processing.ts`), en het wegschrijven van verwerkte data (`parsed-logger.ts`). |
| `helios/` | Communicatie met de Helios-API: inloggen, de startlijst/vliegtuigenlijst periodiek ophalen en lokaal cachen (`helios-inbound-worker.ts`), en wijzigingen (starttijd, landingstijd, sleephoogte, ...) terugschrijven naar Helios (`helios-outbound-worker.ts`). `apiservice/` bevat de losse HTTP-clients per Helios-endpoint. Flarm.js logt in met een verklaring, ondertekend met zijn privésleutel (`Login/Systeem`), en krijgt een access token van 15 minuten; iedere 10 minuten, en na een 401, logt het opnieuw in (`api.service.ts`, `login.service.ts`). |
| `mqtt/` | Luistert op een MQTT-broker waarop Helios wijzigingen publiceert (push), als aanvulling op de periodieke polling in `helios/` (`mqtt.service.ts`). Verstuurt ook de heartbeat op `gezc/heartbeat/Flarm API/<INSTANCE>` (retained, met Last Will): na het opstarten, iedere minuut (cron, op seconde 0, alle applicaties tegelijk) en bij iedere ERROR in de log (`heartbeat.service.ts`, `heartbeat.bericht.ts`, `heartbeat.transport.ts`; zie Helios handleiding 7.6). `GET /Health` (zonder inloggen, poort 3000) geeft het laatste heartbeat bericht: HTTP 200 als `STATUS_GOED`, anders 503, ook zonder MQTT (`health.controller.ts`, handleiding 7.8); de Docker image gebruikt het als `HEALTHCHECK`. |
| `pegasus/` | Websocket-gateway (`websocket.gateway.ts`) en de logica die bepaalt wélke updates de moeite waard zijn om naar verbonden front-end clients te sturen (`pegasus.service.ts`). Alleen een ingelogde starttoren mag verbinden (`websocket-toegang.service.ts`), zie [Docker](#docker). |
| `shared/` | De gedeelde event-namen (enums) en de `GliderStatus`-enum, zie [Events](#events). |
| `types/` | Gegenereerde/handmatige TypeScript-types voor de Helios-API-datasets (starts, vliegtuigen, daginfo, ...). |
| `common/` | Configuratie laden (`configuration.ts`), simpele bestands-cache (`storage.service.ts`), overige utilities. |

Iedere module heeft een eigen `*.module.ts`; ze worden allemaal samengevoegd in `app.module.ts`.

## Beginnen: de ontwikkelomgeving

**Nodig:** Git, Node.js 24 en een werkende Helios.js op je eigen computer, met de database en de MQTT broker in Docker. Hoe je
die opzet staat in de handleiding: [ontwikkelomgeving (3)](https://geldersezweefvliegclub.github.io/Helios.js/030-ontwikkelen.html) en [Helios.js starten (5)](https://geldersezweefvliegclub.github.io/Helios.js/050-starten.html).

1. **Haal de code op en installeer:**

   ```bash
   git clone https://github.com/geldersezweefvliegclub/Flarm.js.git
   cd Flarm.js
   npm install
   ```
2. **Maak een account voor de koppeling** in je eigen Helios: een lid met de inlognaam `flarm` en het lidtype
   *Systeem account*. Een wachtwoord is niet nodig.
3. **Maak een sleutel.** Lokaal draait Helios.js niet in Docker, dus voer dit uit in de map van **Helios.js**:

   ```bash
   (umask 077; npm run -s sleutel -- maak flarm "mijn computer" > ../Flarm.js/helios-sleutel.pem)
   ```

   De `-s` is nodig, anders komt er ook tekst van npm in het bestand. Gebruik op Windows Git Bash, want PowerShell kan het
   bestand in een andere tekencodering opslaan.
4. **Maak de instellingen.** Kopieer `example.env` naar `.env` en pas minimaal dit aan:

   ```ini
   HELIOS_URL=http://localhost:3000/
   HELIOS_USERNAME=flarm
   HELIOS_SLEUTEL_PATH=./helios-sleutel.pem
   MQTT_BROKER_URL=mqtt://localhost:1883
   OGN_APRS_USER=MIJNNAAM-DEV
   VLIEGVELD_GEOJSON=./EHTL.geojson
   ```

   `OGN_APRS_USER` is je eigen naam bij het OGN netwerk; gebruik niet die van productie.
5. **Start de applicatie.** Flarm.js luistert altijd op poort 3000, net als Helios.js. Draait Helios.js op dezelfde computer, start
   Flarm.js dan in Docker met een andere poort naar buiten:

   ```bash
   docker build -t flarm .
   docker run --rm --name flarm --env-file .env -p 3014:3000 \
     -e HELIOS_URL=http://host.docker.internal:3000 \
     -e MQTT_BROKER_URL=mqtt://host.docker.internal:1883 \
     -v "$(pwd)/helios-sleutel.pem:/app/helios-sleutel.pem:ro" \
     -v "$(pwd)/EHTL.geojson:/app/EHTL.geojson:ro" flarm
   ```

   Draait Helios.js ergens anders, zet dat adres dan in `HELIOS_URL` en gebruik `npm run start:dev`. Dat herstart vanzelf na een
   wijziging in de code.
6. **Controleer.** `GET /Health` geeft HTTP 200, in Docker op [http://localhost:3014/Health](http://localhost:3014/Health), met
   `npm run start:dev` op poort 3000. Buiten vliegdagen komt er weinig binnen: speel dan een opname af met `OGN_SIMULATOR`, zie
   [Logging en data-opname](#logging-en-data-opname).

> **Let op.** Flarm.js schrijft starttijden, landingstijden en aanmeldingen in de Helios waar `HELIOS_URL` naar wijst, ook met
> `NODE_ENV=Local`. Laat die daarom nooit vanaf je eigen computer naar productie wijzen.

Testen en bouwen:

```bash
npm test
npm run build
npm run lint          # eslint --fix
npm run format        # prettier
npm run start:debug   # met debugger
```

## Inloggen met een sleutel

Flarm.js logt bij Helios.js in met een **privésleutel**, niet met een wachtwoord (`private_key_jwt`, zie de
[handleiding, 10.0](https://geldersezweefvliegclub.github.io/Helios.js/345-koppelingen-sleutel.html)).

- **Hoe het werkt.** De koppeling ondertekent met zijn privésleutel een verklaring die een minuut geldig is. Helios.js
  controleert die met de publieke sleutel en geeft een access token van 15 minuten. Iedere 10 minuten, en na een 401, logt de
  koppeling opnieuw in.
- **Waarom.** De sleutel zelf gaat nooit over het netwerk en Helios.js bewaart alleen de publieke helft. Een gelekte sleutel
  trek je in zonder dat de andere koppelingen er last van hebben.
- **Eén sleutel per koppeling.** De sleutel hoort bij het account in `HELIOS_USERNAME`, met het lidtype *Systeem account*.
  Gebruik per omgeving (ontwikkeling, test, productie) een andere sleutel.

**Maken**, op de server van Helios.js. De container heet hier `helios`, in het compose voorbeeld van de handleiding `dev-helios`:

```bash
(umask 077; docker exec helios sleutel maak flarm "omschrijving" > helios-sleutel.pem)
```

Helios.js toont de privésleutel één keer en bewaart hem niet. Door `>` komt hij in een bestand op de server, niet in de
container. Zet de plek van dat bestand in `HELIOS_SLEUTEL_PATH`.

**Bekijken, vervangen en intrekken:**

```bash
docker exec helios sleutel lijst                       # eerst de ingetrokken, daarna de actieve sleutels
docker exec helios sleutel intrekken <kenmerk>         # werkt direct
docker exec helios sleutel opruimen                    # alle ingetrokken sleutels definitief verwijderen
```

Een account mag twee actieve sleutels hebben, zodat je kunt vervangen zonder onderbreking: maak een nieuwe, zet die op de plek
van de oude en trek daarna de oude in.

> Zet de privésleutel nooit in git, in een image, in een e-mail of in een chat. `*.pem` staat in `.gitignore` en `.dockerignore`.

## Docker

De image `gezc/flarm.js:latest` staat op Docker Hub en wordt bij iedere push gebouwd. Voorbeeld van een `docker-compose.yml`:

```yaml
services:
  flarm:
    image: gezc/flarm.js:latest
    container_name: flarm
    restart: unless-stopped
    env_file: .env                 # de overige instellingen, zie example.env
    environment:
      HELIOS_URL: "http://helios:3000/"
      HELIOS_USERNAME: "flarm"
      HELIOS_SLEUTEL_PATH: "/data/helios-sleutel.pem"
      VLIEGVELD_GEOJSON: "/data/EHTL.geojson"
      MQTT_BROKER_URL: "mqtt://mosquitto:1883"
      INSTANCE: "Productie"
    volumes:
      - ./helios-sleutel.pem:/data/helios-sleutel.pem:ro
      - ./EHTL.geojson:/data/EHTL.geojson:ro
    networks: [backend, proxy]

networks:
  backend:                         # hierin draaien Helios.js en de MQTT broker
    external: true
  proxy:                           # hierin draait Nginx Proxy Manager
    external: true
```

- **Eerst de bestanden, dan starten.** Maak `helios-sleutel.pem`, `EHTL.geojson` en `.env` voordat je
  de container start. Bestaat een bestand niet, dan maakt Docker op die plek een lege map en werkt de koppeling niet. Hoe je dat
  herstelt staat in de [handleiding, 10.0.8](https://geldersezweefvliegclub.github.io/Helios.js/345-koppelingen-sleutel.html#overstappen).
- **Namen.** `helios`, `mosquitto` en de netwerken zijn voorbeelden: gebruik de namen van je eigen installatie.
- **Controle.** `docker ps` toont `healthy` zodra de koppeling is ingelogd.

```bash
docker compose up -d
docker logs -f flarm
```

Pegasus maakt een websocket verbinding met Flarm.js. Laat Nginx Proxy Manager het domein doorsturen naar `http://flarm:3000` en zet
*Websockets Support* aan. Het adres staat in Pegasus als `flarm_url`.

De websocket is alleen voor een ingelogde **starttoren**. Pegasus stuurt bij het verbinden zijn Helios access token mee
(`auth.token` van socket.io) en Flarm.js laat Helios.js dat controleren met `Login/GetUserInfo`. Is het token verlopen, dan verbreekt
Flarm.js de verbinding en verbindt Pegasus opnieuw met een nieuw token. Pegasus en `HELIOS_URL` moeten dus dezelfde Helios.js
gebruiken. Bij een weigering staat de reden in `err.data.code` van `connect_error`:

| Code | Betekenis | Pegasus |
|---|---|---|
| `TOKEN_ONGELDIG` | Geen token, verlopen of geweigerd door Helios.js. | Vernieuwt het token en probeert het opnieuw. |
| `HELIOS_ONBEREIKBAAR` | Het token kon niet gecontroleerd worden. | Probeert het later opnieuw. |
| `GEEN_RECHTEN` | De gebruiker is geen starttoren. | Stopt. |

> **Bijwerken.** Zet eerst de nieuwe Pegasus neer en daarna pas deze versie van Flarm.js: een oude Pegasus stuurt geen token mee
> en wordt geweigerd.

Een compleet voorbeeld met de database, Helios.js en alle koppelingen staat in de
[handleiding, 2.5](https://geldersezweefvliegclub.github.io/Helios.js/020-beginnen.html#compose). Zelf een image bouwen: `docker build -t flarm .`

## Configuratie

Alle configuratie komt, net als bij de andere applicaties, uit een `.env`-bestand (zie
`common/configuration.ts` voor de standaardwaarden). Alleen de baangeometrie staat in een
apart GeoJSON-bestand, waar `VLIEGVELD_GEOJSON` naar verwijst.

### `.env`

Zie `example.env` als startpunt, kopieer naar `.env`:

| Variabele | Betekenis |
|---|---|
| `NODE_ENV` | Omgevingsnaam, wordt alleen gebruikt in de logging-metadata. |
| `INSTANCE` | Naam van deze instantie/deployment, voor de logging-metadata en de naam in de heartbeat (`Flarm API/<INSTANCE>`). |
| `OGN_LOG_DIR` | Map waarin de ruwe, binnenkomende OGN/APRS-regels worden weggeschreven (zie `ogn-recorder.ts`). Leeg = niet opnemen; niet gezet = in `/recordings` (Docker). |
| `PARSED_LOG_DIR` | Map waarin de verwerkte, per-bericht statusdata wordt weggeschreven (zie `parsed-logger.ts`). Leeg = niet opnemen; niet gezet = in `/recordings` (Docker). |
| `LOGGER_LEVEL` | Winston log-niveau (`debug`, `verbose`, `info`, ...). De console en Seq krijgen nooit meer dan `info`; `verbose` en `debug` gaan alleen naar het logbestand. |
| `LOGGER_SERVER_URL` | (optioneel) URL van een [Seq](https://datalust.co/seq) log-server; als gezet, worden logs ook daarheen gestuurd. |
| `LOGGER_API_KEY` | (optioneel) API-key voor bovenstaande Seq-server. |
| `LOGGER_FILE_DIR` | (optioneel) map voor het logbestand `flarm.log` (maximaal 2 bestanden van 10 MB), wordt zo nodig aangemaakt; niet gezet = geen logbestand. |
| `LOGGER_FILE_LEVEL` | (optioneel) niveau van het logbestand, standaard `LOGGER_LEVEL`. |
| `ACCESS_LOG_DIR` | (optioneel) Map voor de access log van alle HTTP requests, in het standaard *combined* formaat (Apache/nginx), te analyseren met bijv. GoAccess. Iedere dag een nieuw bestand: `access.log`, om middernacht hernoemd naar `access-JJJJ-MM-DD.log`. Leeg = geen access log. |
| `ACCESS_LOG_DAGEN_BEWAREN` | (optioneel) Aantal dagen dat oude access log bestanden bewaard blijven. Standaard `31`. |
| `TRUST_PROXY` | (optioneel) Achter een reverse proxy: het aantal proxies (`1` = alleen Nginx Proxy Manager), zodat het adres van de client uit `X-Forwarded-For` komt. Alleen zetten als Flarm.js uitsluitend via de proxy bereikbaar is. |
| `OGN_SIMULATOR` | Pad naar een opgenomen sessie (zie `OGN_LOG_DIR`) die wordt afgespeeld in plaats van een live verbinding. Leeg = live verbinden. |
| `OGN_APRS_SERVER` | APRS-IS server. Standaard `aprs.glidernet.org`. |
| `OGN_APRS_PORT` | APRS-IS poort. Standaard `14580`. |
| `OGN_APRS_USER` | APRS-IS login-naam, bv. `GEZC-EHTL`. Leeg = willekeurig gegenereerd. |
| `OGN_APRS_FILTER` | Geografisch filter `r/lat/lon/radius(km)`, bv. `r/52.06/5.94/15`. |
| `MQTT_BROKER_URL` | Broker waarop Helios wijzigingen publiceert, bv. `mqtt://broker.example.com:1883`. Leeg = MQTT uitgeschakeld (alleen polling, geen heartbeat). |
| `MQTT_TOPIC` | Topic waarop Helios.js publiceert. Standaard `gezc/helios`. |
| `MQTT_USERNAME` / `MQTT_PASSWORD` | (optioneel) Inloggegevens voor de broker. |
| `HELIOS_URL` | Basis-URL van de Helios-API. |
| `HELIOS_USERNAME` | Inlognaam van het systeem account in Helios. |
| `HELIOS_SLEUTEL_PATH` | Bestand met de privésleutel (PEM) van dat account; maken met `docker exec helios sleutel maak <inlognaam> > helios-sleutel.pem`. |
| `VLIEGVELD_CODE` | Het vliegveld dat gevolgd wordt; moet overeenkomen met een `CODE` in Helios (zie ref_types). Standaard `EHTL`. |
| `VLIEGVELD_HOOGTE` | Veldhoogte in meters, voor AGL-hoogteberekeningen. Standaard `80`. |
| `VLIEGVELD_GEOJSON` | Pad naar het GeoJSON-bestand met de baanpolygonen (zie hieronder). Leeg = geen geofence, alle posities tellen als binnen het veld. |

### Baangeometrie (GeoJSON)

`VLIEGVELD_GEOJSON` wijst naar een GeoJSON `FeatureCollection` met één `Polygon`-feature per
baan(combinatie). In `properties.banen` staan de baancodes (zoals in Helios) waarvoor die
polygoon geldt. Zie `EHTL.geojson` als voorbeeld; het bestand is te bewerken met bv.
[geojson.io](https://geojson.io) of QGIS.

```json
{
  "type": "FeatureCollection",
  "features": [
    {
      "type": "Feature",
      "properties": { "naam": "04C-22C", "banen": ["04C", "22C"] },
      "geometry": { "type": "Polygon", "coordinates": [[[5.91, 52.05], "..."]] }
    }
  ]
}
```

Op basis van de actieve baan (uit de Helios-daginfo) wordt de bijbehorende polygoon gebruikt
om te bepalen of een vliegtuig zich binnen het vliegveld bevindt
(`getVliegveld`/`isInsidePolygon`/`loadGeoFence` in `helios-inbound-worker.ts`).

## Events

De applicatie is opgebouwd rond vier groepen events (alle enums/constants in `src/shared/`
en `src/mqtt/mqtt.events.ts`), verstuurd via NestJS's `EventEmitter2`. Een handler abonneert
zich met `@OnEvent(...)`.

### `FlarmEvents` (`shared/FlarmEvents.ts`)

Uitgezonden door `FlarmOgnService`, ontvangen door `ProcessingService`.

| Event | Payload | Betekenis |
|---|---|---|
| `DataReceived` | `FlarmData` | Een nieuw, geldig en gefilterd Flarm-bericht is binnengekomen (na Kalman-filtering). Triggert de statusmachine in `processing.ts`. |
| `LostFlarm` | `flarmId: string` | Van dit vliegtuig is al 15+ minuten niets meer ontvangen; lokale state (Kalman-filter, cache) is opgeruimd. |

### `GliderEvents` (`shared/GliderEvents.ts`)

Uitgezonden door `ProcessingService` op basis van vluchtstatus-overgangen, ontvangen door
`HeliosOutboundWorker` (die de wijziging naar Helios wegschrijft).

| Event | Payload | Betekenis |
|---|---|---|
| `GliderStart` | `startID: number` | Vliegtuig is opgestegen → starttijd opslaan in Helios. |
| `GliderLanded` | `startID: number` | Vliegtuig is geland (direct, voorspeld op basis van extrapolatie, of na een lange stilte) → landingstijd opslaan. |
| `SleepHoogte` | `startID: number, hoogte: number` | Een sleepvliegtuig is geland; `startID` is de start van het **gesleepte zweefvliegtuig** (opgezocht via `SLEEPKIST_ID`), `hoogte` de bereikte sleephoogte. |
| `StartMethodeDetermined` | `startID: number, startMethode: StartMethode, sleepkistID: number` | 30 seconden na het opstijgen bepaalt Flarm-data (klimsnelheid, en zo nodig positie/snelheid/koers t.o.v. andere vliegtuigen) of het een lier-, sleep- of zelfstart was. Wordt gebruikt om `SLEEPKIST_ID` in Helios te corrigeren als dat nog ontbrak of fout was, en om bij een afwijkende startmethode een opmerking te plaatsen. |
| `GliderAanmelden` | `vliegtuigID: number, vliegveldID: number` | Vliegtuig is (voor het eerst) binnen het vliegveld gedetecteerd en moet als "aanwezig" worden aangemeld. |

### `HeliosEvents` (`shared/HeliosEvents.ts`)

Uitgezonden door `HeliosInboundWorker`/`HeliosOutboundWorker`, ontvangen door
`ProcessingService` en `PegasusService`.

| Event | Payload | Betekenis |
|---|---|---|
| `StartsGeladen` | — | De lokale cache van starts (`startsStore`) is (opnieuw) geladen of bijgewerkt (via de periodieke poll of via een MQTT-update). Triggert o.a. `ProcessingService.mapStartOnFlarm()`, dat de juiste start weer aan elk gevolgd vliegtuig koppelt. |
| `OnStartRecorded` | `startID: number` | De starttijd is succesvol in Helios opgeslagen → `PegasusService` stuurt de bijgewerkte start naar de front-end. |
| `OnLandedRecorded` | `startID: number, start: HeliosStart` | De landingstijd is succesvol in Helios opgeslagen → `PegasusService` stuurt deze start naar de front-end en `HeliosInboundWorker` haalt hem uit `startsStore`. |

### `WebSocketEvents` (`shared/WebSocketEvents.ts`)

Interne event-bus tussen `ProcessingService`/`PegasusService` en de websocket-laag
(`pegasus/`); geen directe koppeling met externe systemen.

| Event | Payload | Betekenis |
|---|---|---|
| `OnConnect` | — | Een front-end client heeft verbinding gemaakt (`websocket.gateway.ts`) → `PegasusService` wist zijn "laatst verstuurd"-cache, en `ProcessingService.stuurAlles()` stuurt de volledige huidige status van alle gevolgde vliegtuigen opnieuw. |
| `OnDisconnect` | — | Gereserveerd; momenteel geen listener. |
| `PublishFlarm` | `FlarmDataWithStatus` | Nieuwe of gewijzigde status van een gevolgd vliegtuig. `PegasusService` bepaalt op basis hiervan (throttling/dedupe) of er echt iets naar de front-end moet. |
| `SendFlarmMessage` | vlak object (zie `pegasus.service.ts: sendFlarmMessage`) | Daadwerkelijk te versturen bericht → `websocket.gateway.ts` zendt dit als `flarm`-event naar alle clients. |
| `SendStartMessage` | vlak object (zie `pegasus.service.ts: publishStart`) | Daadwerkelijk te versturen start-update → verzonden als `start`-event naar alle clients. |

### MQTT-events (`mqtt/mqtt.events.ts`)

Uitgezonden door `MqttService` zodra er een MQTT-bericht van Helios binnenkomt, ontvangen
door `HeliosInboundWorker` om zijn lokale cache direct (zonder te wachten op de volgende
polling-ronde) bij te werken. Payload is steeds een `HeliosMqttEvent { type, voor, resultaat,
recordId }`, met `voor`/`resultaat` de rij vóór/ná de wijziging.

| Event | Helios-tabel |
|---|---|
| `MQTT_STARTLIJST` | `oper_startlijst` (starts) |
| `MQTT_VLIEGTUIGEN` | `ref_vliegtuigen` (vliegtuigen) |
| `MQTT_DAGINFO` | `oper_daginfo` |
| `MQTT_AANWEZIG` | `oper_aanwezig_vliegtuigen` |

## Dataflow (samenvatting)

```
OGN/APRS-netwerk
   │  (TCP, of simulator-bestand)
   ▼
FlarmOgnService            ── parsen, dupliceer-/ruisfilter, Kalman-filter per vliegtuig
   │  FlarmEvents.DataReceived
   ▼
ProcessingService          ── statusmachine per vliegtuig (opstijgen/vliegen/circuit/landen)
   │                              │
   │ GliderEvents.*               │ WebSocketEvents.PublishFlarm
   ▼                              ▼
HeliosOutboundWorker          PegasusService ── bepaalt of update de moeite waard is
   │  schrijft terug via           │ WebSocketEvents.Send*Message
   │  Helios REST-API               ▼
   ▼                          WebsocketGateway ── socket.io naar front-end clients
Helios (extern systeem)
   │  MQTT-publicaties (push)
   ▼
MqttService  ──  MQTT_* events  ──  HeliosInboundWorker (lokale cache: starts, vliegtuigen, ...)
                                          ▲
                                          │ ook periodiek ververst via @Cron polling
```

## Logging en data-opname

- Logging loopt via Winston (`main.ts`); niveau via `LOGGER_LEVEL`, optioneel ook naar een
  [Seq](https://datalust.co/seq)-server (`LOGGER_SERVER_URL`/`LOGGER_API_KEY`).
- **Ruwe OGN-data**: als `OGN_LOG_DIR` gezet is, schrijft `ogn-recorder.ts` elke ontvangen
  regel (met timestamp) weg, per uur een nieuw bestand, oudere bestanden worden na een uur
  gecomprimeerd (`.gz`) en na 14 dagen verwijderd. Dit zijn ook de bestanden die je terug
  kunt afspelen via `OGN_SIMULATOR` in `.env`.
- **Verwerkte data**: als `PARSED_LOG_DIR` gezet is, schrijft `parsed-logger.ts` elk verwerkt
  `FlarmDataWithStatus`-object weg (zelfde rotatie-/retentiebeleid als hierboven). Handig om
  achteraf te analyseren hoe de statusmachine een vlucht heeft geïnterpreteerd.
- Beide opnames worden overgeslagen zolang `OGN_SIMULATOR` gezet is (dan speel je immers al
  een opname af, en wil je die niet opnieuw wegschrijven).
