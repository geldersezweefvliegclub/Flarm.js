import {Injectable, Logger, OnModuleInit} from '@nestjs/common';
import {HeliosStartDataset, HeliosType, HeliosVliegtuigenDataset} from "../types/Helios";
import {StartsService} from "./apiservice/starts.service";
import {VliegtuigenService} from "./apiservice/vliegtuigen.service";
import {TypesService} from "./apiservice/types.service";
import {LoginService} from "./apiservice/login.service";
import {ConfigService} from "@nestjs/config";
import {DateTime} from "luxon";
import {EventEmitter2, OnEvent} from "@nestjs/event-emitter";
import {HeliosEvents} from "../shared/HeliosEvents";
import * as fs from 'fs'
import {DaginfoService} from "./apiservice/daginfo";
import {AanwezigVliegtuigService} from "./apiservice/aanwezig-vliegtuig.service";
import {MQTT_STARTLIJST, HeliosMqttEvent} from "../mqtt/mqtt.events";
import {Cron} from "@nestjs/schedule";

// Via MQTT stuurt Helios.js het database record: DATUM als "2026-12-31T00:00:00.000Z" en een tijd als
// "1970-01-01T21:34:00.000Z" (lokale tijd, de Z heeft geen betekenis). Omzetten naar het formaat van de API:
// "2026-12-31" en "21:34"
const naarDatum = (datum?: string | null): string | null | undefined => datum ? datum.substring(0, 10) : datum;
const naarTijd  = (tijd?: string | null): string | null | undefined => tijd?.includes('T') ? tijd.substring(11, 16) : tijd;

@Injectable()
export class HeliosInboundWorker implements OnModuleInit {
    private readonly logger = new Logger(HeliosInboundWorker.name);

    public startsStore: HeliosStartDataset[] = [];
    public vliegtuigenStore: HeliosVliegtuigenDataset[] = [];
    public vliegveld: HeliosType = undefined;

    private geoFence: any = undefined;

    constructor(private readonly configService: ConfigService,
                private readonly typesService: TypesService,
                private readonly startsService: StartsService,
                private readonly loginservice: LoginService,
                private readonly eventEmitter: EventEmitter2,
                private readonly dagInfoService: DaginfoService,
                private readonly vliegtuigenService: VliegtuigenService,
                private readonly aanwezigVliegtuigService: AanwezigVliegtuigService) {
    }

    onModuleInit() {
        this.logger.log('HeliosInboundWorker has been initialized.');

        setTimeout(() => {
            this.loadVliegtuigen();
            this.loadVliegveld();
        }, 5 * 1000);

        setTimeout(() => {
            this.loadStarts();
            this.loadAanwezig();
        }, 10 * 1000);
    }

    // Ophalen van de lijst van vliegtuigen die op dit moment aanwezig zijn op het vliegveld
    @Cron('0 */5 9-21 * * *')
    loadAanwezig(): void {
        this.aanwezigVliegtuigService.getAanwezig();
    }

    // Er is een start aangepast / ingevoerd, via MQTT krijgen we dit in real-time door. Update de interne cache
    @OnEvent(MQTT_STARTLIJST)
    onStartlijstUpdated(_event: HeliosMqttEvent): void {
        const record = _event.resultaat as unknown as HeliosStartDataset;

        if (record === undefined || record === null)    // bevat geen data
            return;

        const updatedStart: HeliosStartDataset = {
            ...record,
            DATUM: naarDatum(record.DATUM),
            STARTTIJD: naarTijd(record.STARTTIJD),
            LANDINGSTIJD: naarTijd(record.LANDINGSTIJD),
        };

        if (this.vliegveld === undefined)  // Flarm werkt per vliegveld, configuratie is nog niet geladen
            return;

        if (updatedStart.VELD_ID !== this.vliegveld.ID)  // De start is op een ander vliegveld
            return;

        if (updatedStart.DATUM !== DateTime.now().toISODate())
            return;

        const idx = this.startsStore.findIndex((s) => s.ID === _event.recordId);

        if (updatedStart.LANDINGSTIJD) {
            // geland: hoort niet in de startsStore (zie loadStarts), anders koppelt de volgende vlucht aan deze start
            if (idx < 0) return;
            this.startsStore.splice(idx, 1);
        } else if (idx >= 0) {
            this.startsStore[idx] = updatedStart;       // start bestaat al, update
        } else {
            this.startsStore.push(updatedStart);        // start bestaat nog niet, toevoegen
        }

        // Laat weten dat de starts zijn bijgewerkt, zodat andere services (zoals Flarm) hun interne cache kunnen bijwerken
        this.eventEmitter.emit(HeliosEvents.StartsGeladen);
    }

    // Iedere 5 minuten halen we de starts op, fallback als we een MQTT event gemist hebben.
    // We halen alleen starts op van vandaag, en alleen starts die nog niet geland zijn.
    @Cron('0 */5 9-21 * * *')
    loadStarts(): void {
        this.logger.verbose('StartsService: loadStarts');
        if (this.vliegveld === undefined) {
            // nog niet geladen, bv. omdat Helios bij het opstarten niet bereikbaar was: opnieuw proberen en
            // niet wachten tot de volgende keer dat de cron van loadVliegveld afgaat
            this.logger.warn('Vliegveld nog onbekend, opnieuw ophalen');
            this.loadVliegveld();
            return;
        }

        const datum = DateTime.now().toISODate();
        this.startsService.getStarts( false, null, { BEGIN_DATUM: datum, EIND_DATUM: datum }).then((starts) => {
            var startlijst:HeliosStartDataset[] = [];
            starts.forEach((start) => {     // ophalen start van vandaag
                if (start.VELD_ID === this.vliegveld.ID) {          // alleen starts van dit veld
                    if (start.LANDINGSTIJD === null) {              // nog niet geland
                        startlijst.push(start);
                    }
                }
            });
            this.startsStore = startlijst;
            this.eventEmitter.emit(HeliosEvents.StartsGeladen);
        }).catch((e) => {
            this.logger.error(`Error ophalen starts: ${e?.message ?? e}`);
        });
    }

    // 1x per uut ophalen van alle vliegtuigen die we in helios kennen,
    // alleen vliegtuigen met een flarmcode zijn interessant, want alleen die kunnen we volgen via Flarm.
    @Cron('0 0 9-21 * * *')
    loadVliegtuigen() {
        this.logger.verbose('VliegtuigenService: loadVliegtuigen');
        this.vliegtuigenService.getVliegtuigen().then((vliegtuigen) => {
            // alleen vliegtuigen met flarmcode zijn interessant. Geen lijst (niet ingelogd en geen cache), dan houden
            // we de vliegtuigen die we al hadden
            if (vliegtuigen.length > 0) {
                this.vliegtuigenStore = vliegtuigen.filter((vliegtuig) => !!vliegtuig.FLARMCODE);
            }
        }).catch((e) => {
            this.logger.error(`Error ophalen vliegtuigen: ${e?.message ?? e}`);
        });
    }

    // 1x per uur halen we het vliegveld op, zodat we weten welk vliegveld we volgen.
    // Dit is nodig voor het ophalen van starts en daginfo.
    @Cron('0 0 9-21 * * *')
    loadVliegveld() {
        const vliegveldCode = this.configService.get('Vliegveld.code');

        this.logger.verbose('StartsService: loadVliegveld');
        this.typesService.getTypes({['GROEP']: 9 }).then((t) => {
            const vliegveld = t.find((type) => type.CODE?.toLowerCase() === vliegveldCode?.toLowerCase());
            if (vliegveld) {
                this.vliegveld = vliegveld;
                this.loadGeoFence();
            }
            else if (t.length > 0) {
                this.logger.error(`Vliegveld '${vliegveldCode}' niet gevonden in Helios (types groep 9)`);
            }
            // geen types (niet ingelogd en geen cache): het eerder geladen vliegveld blijft staan
        }).catch((e) => {
            this.logger.error(`Error ophalen vliegveld: ${e?.message ?? e}`);
        });
    }


    // interne functie om vliegeveld op te halen
    public getVliegveld(): HeliosType {
        return this.vliegveld;
    }

    // zoek een vliegtuig op basis van de flarmcode, ongeacht hoofdletters of kleine letters
    public getVliegtuigByFlarmcode(flarmcode: string): HeliosVliegtuigenDataset {
        return this.vliegtuigenStore.find((vliegtuig) => vliegtuig.FLARMCODE.toLowerCase().includes(flarmcode.toLowerCase()));
    }

    // welke sleepvliegtuigen kennen we
    public getSleepkisten(): HeliosVliegtuigenDataset[] {
        return this.vliegtuigenStore.filter(vliegtuig => vliegtuig.SLEEPKIST === true);
    }

    // De huidige start van een vliegtuig (de startsStore bevat alleen starts van vandaag die nog niet geland zijn).
    // Eerst een start die al een starttijd heeft: de laatst gestarte (laatste STARTTIJD, bij gelijke tijd het
    // hoogste ID). Een oudere start zonder landingstijd is dan een vorige vlucht waarvan de landing gemist is.
    // Is er geen gestarte start, dan de eerst ingevoerde start zonder starttijd.
    public getStart(vliegtuigID: number): HeliosStartDataset {
        const starts = this.startsStore.filter((start) => start.VLIEGTUIG_ID === vliegtuigID);

        const gestart = starts.filter((start) => !!start.STARTTIJD).sort((a, b) =>
            (a.STARTTIJD !== b.STARTTIJD) ? b.STARTTIJD.localeCompare(a.STARTTIJD) : b.ID - a.ID);
        if (gestart.length > 0) {
            return gestart[0];
        }
        return this.getOngestarteStart(vliegtuigID);
    }

    // De start waar een zojuist gedetecteerde start (opstijgen vanaf de grond) bij hoort. Heeft het vliegtuig een
    // start zonder starttijd, dan is dat deze vlucht, ook als een vorige vlucht nog niet is afgesloten (landing
    // gemist). Anders de huidige start (getStart); heeft die al een starttijd, dan laat de outbound worker hem staan.
    public getStartVoorVertrek(vliegtuigID: number): HeliosStartDataset {
        return this.getOngestarteStart(vliegtuigID) ?? this.getStart(vliegtuigID);
    }

    // de eerst ingevoerde (laagste ID) start van dit vliegtuig zonder starttijd
    private getOngestarteStart(vliegtuigID: number): HeliosStartDataset {
        const ongestart = this.startsStore
            .filter((start) => start.VLIEGTUIG_ID === vliegtuigID && !start.STARTTIJD)
            .sort((a, b) => a.ID - b.ID);
        return (ongestart.length > 0) ? ongestart[0] : null;
    }

    // De starttijd is door Flarm in Helios opgeslagen (helios-outbound-worker.ts). Direct in de lokale cache
    // bijwerken, zodat getStart() de nieuwe vlucht teruggeeft en niet wacht op MQTT of de volgende polling-ronde.
    @OnEvent(HeliosEvents.OnStartRecorded)
    onStartRecorded(startID: number, starttijd: string): void {
        const start = this.getStartByID(startID);
        if (start && !start.STARTTIJD) {
            start.STARTTIJD = starttijd;
            this.eventEmitter.emit(HeliosEvents.StartsGeladen);
        }
    }

    // De landingstijd is door Flarm in Helios opgeslagen (helios-outbound-worker.ts). Direct uit de lokale cache halen,
    // daar staan alleen starts in die nog niet geland zijn, en niet wachten op MQTT of de volgende polling-ronde.
    @OnEvent(HeliosEvents.OnLandedRecorded)
    onLandedRecorded(startID: number): void {
        const idx = this.startsStore.findIndex((s) => s.ID === startID);
        if (idx >= 0) {
            this.startsStore.splice(idx, 1);
            this.eventEmitter.emit(HeliosEvents.StartsGeladen);
        }
    }

    // start op basis van database ID
    public getStartByID(startID: number): HeliosStartDataset {
        return this.startsStore.find((start) => start.ID === startID);
    }

    // Zoek de start van het zweefvliegtuig dat op dit moment gesleept wordt door een sleepvliegtuig.
    // Wordt gebruikt als het sleepvliegtuig geland is: we willen dan weten voor welke start (welk zweefvliegtuig)
    // we de bereikte sleephoogte (SLEEP_HOOGTE) moeten opslaan.
    //
    // SLEEPKIST_ID staat op de start van het zweefvliegtuig en verwijst naar het vliegtuig-ID van de sleepkist
    // (dit veld wordt normaal door de toren ingevuld bij het inplannen van de start, en indien nodig
    // automatisch gecorrigeerd zodra Flarm het sleepvliegtuig heeft herkend, zie helios-outbound-worker.ts).
    //
    // Een start komt alleen in aanmerking als:
    //  - SLEEPKIST_ID overeenkomt met het sleepvliegtuig dat nu landt
    //  - STARTTIJD gevuld is (het zweefvliegtuig is echt gestart)
    //  - LANDINGSTIJD nog leeg is (het zweefvliegtuig is nog in de lucht; het sleepvliegtuig landt immers
    //    eerder dan het zweefvliegtuig dat het net gesleept is
    //
    // Zijn er (bij een dataprobleem) toch meerdere kandidaten, dan kiezen we de laatst gestarte
    // (laatste STARTTIJD, bij gelijke tijd het hoogste start-ID).
    public getStartBySleepkistID(sleepkistVliegtuigID: number): HeliosStartDataset {
        const starts : HeliosStartDataset[] = this.startsStore.filter((start) =>
            start.SLEEPKIST_ID === sleepkistVliegtuigID && !!start.STARTTIJD &&  !start.LANDINGSTIJD
        ).sort(
            (a, b) =>
            {
                if (a.STARTTIJD !== b.STARTTIJD) {
                    return b.STARTTIJD.localeCompare(a.STARTTIJD);
                }
                return b.ID - a.ID;
            });

        return (starts.length > 0) ? starts[0] : null;
    }

    // ophalen van de banengeometrie van het vliegveld,
    // zodat we kunnen bepalen of een vliegtuig binnen of buiten het vliegveld vliegt.
    @Cron('0 */10 * * * *')
    loadGeoFence() {
        const fileGeoJSON: string = this.configService.get('Vliegveld.GeoJSON');
        if (!fileGeoJSON)                                                           // geen GeoJSON = geen geofence
        {
            this.geoFence = undefined;
            return
        }

        this.dagInfoService.getDagInfo().then((di) => {
            if (!di) {                                                              // daginfo niet beschikbaar
                this.geoFence = [[0.000, 0.000], [0.001,0.001], [0.002,0.002]];     //hier vliegt niemand, dus geen flarm verwerken
                return;
            }

            let baanCode: string = undefined;
            if (this.vliegveld) {
                if (di.VELD_ID === this.vliegveld.ID) {
                    baanCode = di.BAAN_CODE;
                }
                else if (di.VELD_ID2 === this.vliegveld.ID) {
                    baanCode = di.BAAN_CODE2;
                }
            }
            this.logger.verbose(`Baan code ${baanCode}`);
            if (!baanCode) {
                return;
            }

            // elke feature in de GeoJSON heeft in properties.banen de baancodes waarvoor die polygoon geldt
            try
            {
                const geoJSON = JSON.parse(fs.readFileSync(fileGeoJSON, 'utf8'));
                const feature = geoJSON.features?.find((f) => f.properties?.banen?.includes(baanCode));

                if (feature) {
                    this.geoFence = feature.geometry.coordinates[0];
                    this.logger.log(`Geofence voor baan ${baanCode} geladen uit ${fileGeoJSON}`);
                }
                else {
                    this.logger.warn(`Geen polygoon voor baan ${baanCode} in ${fileGeoJSON}`);
                }
            }
            catch (e) {
                this.logger.error(`Error parsing GeoJSON file ${fileGeoJSON}: ${e?.message ?? e}`);
            }
        }).catch((e) => {
            this.logger.error(`Error ophalen daginfo: ${e?.message ?? e}`);
        });
    }

    // is de flarm positie van het vliegtuig binnen de banengeometrie van het vliegveld? (true = binnen, false = buiten)
    isInsidePolygon(point) {
        // ray-casting algorithm based on
        // https://wrf.ecse.rpi.edu/Research/Short_Notes/pnpoly.html

        var x = point[0], y = point[1];

        if (this.geoFence === undefined || this.geoFence.length == 0)
            return true;

        var inside = false;
        for (var i = 0, j = this.geoFence.length - 1; i < this.geoFence.length; j = i++) {
            var xi = this.geoFence[i][0], yi = this.geoFence[i][1];
            var xj = this.geoFence[j][0], yj = this.geoFence[j][1];

            var intersect = ((yi > y) != (yj > y))
                && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
            if (intersect) inside = !inside;
        }

        return inside;
    };

    // is het vliegtuig reeds aangemeld?
    isAangemeld(vliegtuigID: number): boolean {
        return this.aanwezigVliegtuigService.isAangemeld(vliegtuigID);
    }
}