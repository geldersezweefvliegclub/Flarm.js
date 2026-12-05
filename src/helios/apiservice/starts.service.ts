import {DateTime} from "luxon";
import {Injectable, Logger} from "@nestjs/common";
import {HeliosStart, HeliosStartDataset, HeliosStarts} from "../../types/Helios";
import {KeyValueArray} from "../../common/utils";
import {APIService} from "./api.service";
import {StorageService} from "../../common/storage.service";
import {LoginService} from "./login.service";


@Injectable()
export class StartsService {
    private readonly logger = new Logger(StartsService.name);
    private startsCache: HeliosStarts = undefined;     // return waarde van API call

    constructor(private readonly apiService: APIService,
                private readonly loginService: LoginService,
                private readonly storageService: StorageService) {}

    async getStarts(verwijderd: boolean = false, zoekString?: string, params: KeyValueArray = {}): Promise<HeliosStartDataset[]> {
        let getParams: KeyValueArray = params;

        if (this.startsCache === undefined) {
            this.startsCache = this.storageService.ophalen('starts-guid');      // nieuwe sleutel: oude bestanden hebben geen GUID
        }

        // kunnen alleen data ophalen als we ingelogd zijn
        if (!this.loginService.isIngelogd()) {
            return  (this.startsCache === undefined) ? this.startsCache?.dataset as HeliosStartDataset[] : [];
        }

        if ((this.startsCache != undefined)  && (this.startsCache.hash != undefined)) { // we hebben eerder de lijst opgehaald
            getParams['HASH'] = this.startsCache.hash
        }
        if (zoekString) {
            getParams['SELECTIE'] = zoekString;
        }

        if (verwijderd) {
            getParams['VERWIJDERD'] = "true";
        }

        try {
            const response: Response = await this.apiService.get('Startlijst/GetObjects', getParams);
            this.startsCache = await response.json();
            this.storageService.opslaan('starts-guid', this.startsCache);
        } catch (e) {
            if ((e.responseCode !== 304) && (e.responseCode !== 704)) { // server bevat dezelfde starts als cache
                this.logger.error(`Exception in starts.service.getStarts: ${JSON.stringify(e)}`);
            }
        }
        return this.startsCache?.dataset as HeliosStartDataset[];
    }
    async getStart(id: number): Promise<HeliosStart> {
        // kunnen alleen data ophalen als we ingelogd zijn
        if (!this.loginService.isIngelogd()) {
            return {};
        }
        const response: Response = await this.apiService.get('Startlijst/GetObject', {'GUID': await this.guidVanStart(id)});
        return response.json();
    }

    // Wijzig een start. Flarm.js werkt met het ID (startID), Helios.js wijst een start aan met de GUID: die zetten
    // we erbij als hij ontbreekt
    async updateStart(start: HeliosStart & {GUID?: string}) {
        const replacer = (key:string, value:any) =>
            typeof value === 'undefined' ? null : value;

        try {
            if (!start.GUID && start.ID) {
                start = {...start, GUID: await this.guidVanStart(start.ID)};
            }
            const response: Response = await this.apiService.put('Startlijst/SaveObject', JSON.stringify(start, replacer));
            return response.json();
        }
        catch (e) {
            this.logger.error(`Exception in starts.service.updateStart: ${JSON.stringify(e)}`);
        }
    }

    // De GUID van een start. Eerst in de starts in het geheugen, anders de starts opnieuw ophalen (Flarm.js werkt
    // alleen met de starts van vandaag)
    private async guidVanStart(id: number): Promise<string> {
        const zoek = () => (this.startsCache?.dataset as (HeliosStartDataset & {GUID?: string})[] | undefined)
            ?.find((s) => s.ID === id)?.GUID;
        let guid = zoek();
        if (!guid) {
            const vandaag = DateTime.now().toISODate();
            await this.getStarts(false, undefined, {BEGIN_DATUM: vandaag, EIND_DATUM: vandaag});
            guid = zoek();
        }
        if (!guid) {
            throw new Error(`Start ${id} niet gevonden in Helios`);
        }
        return guid;
    }
}
