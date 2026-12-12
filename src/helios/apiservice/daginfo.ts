import {Injectable, Logger} from "@nestjs/common";
import {HeliosDagInfosDataset, HeliosStarts} from "../../types/Helios";
import {KeyValueArray} from "../../common/utils";
import {APIService} from "./api.service";
import {StorageService} from "../../common/storage.service";
import {LoginService} from "./login.service";
import {DateTime} from "luxon";

@Injectable()
export class DaginfoService {
    private readonly logger = new Logger(DaginfoService.name);
    private dagInfoCache: HeliosStarts = undefined;     // return waarde van API call

    constructor(private readonly apiService: APIService,
                private readonly loginService: LoginService,
                private readonly storageService: StorageService) {}

    async getDagInfo(): Promise<HeliosDagInfosDataset | undefined> {
        let getParams: KeyValueArray = {};

        if (!this.dagInfoCache) {
            this.dagInfoCache = this.storageService.ophalen('daginfo');
        }

        // kunnen alleen data ophalen als we ingelogd zijn
        if (!this.loginService.isIngelogd()) {
            return this.vandaag();
        }

        if ((this.dagInfoCache != undefined)  && (this.dagInfoCache.hash != undefined)) { // we hebben eerder de lijst opgehaald
            getParams['HASH'] = this.dagInfoCache.hash
        }

        getParams['DATUM'] = DateTime.now().toISODate();

        try {
            const response: Response = await this.apiService.get('Daginfo/GetObjects', getParams);
            this.dagInfoCache = await response.json();
            this.storageService.opslaan('daginfo', this.dagInfoCache);
        } catch (e) {
            if ((e.responseCode !== 304) && (e.responseCode !== 704)) { // server bevat dezelfde starts als cache
                this.logger.warn(`Exception in daginfo.service.getDagInfo: ${JSON.stringify(e)}`);
            }
        }
        return this.vandaag();
    }

    // de daginfo van vandaag uit de cache; de cache kan leeg zijn (Helios niet bereikbaar) of van een andere dag
    private vandaag(): HeliosDagInfosDataset | undefined {
        const ds = this.dagInfoCache?.dataset as HeliosDagInfosDataset[] | undefined;
        const di = ds?.[0];
        if (!di || (di.DATUM && !di.DATUM.startsWith(DateTime.now().toISODate()))) {
            return undefined;
        }
        return di;
    }
}
