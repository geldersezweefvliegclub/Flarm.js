import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { registreerControle, verwijderControle } from '../../mqtt/gezondheid';
import {APIService} from   "./api.service";
import {maakVerklaring} from "./login-verklaring";
import {ConfigService} from "@nestjs/config";

// antwoord van Helios.js Login/Systeem
interface LoginTokenResponse {
    Authentication: { AccessToken: string; ExpiresInMs: number };
}

const VERNIEUW_CRON = '0 */10 * * * *';   // nieuw access token ophalen (een access token is 15 minuten geldig)
const BEWAAK_CRON = '30 * * * * *';      // iedere minuut, op seconde 30 (niet tegelijk met heartbeat en vernieuwen)
const GEZONDHEID_HELIOS = 'helios';      // naam van de gezondheidscontrole

// De koppeling kan niet zonder sessie met Helios.js en blijft daarom altijd ingelogd, net als de starttoren (Pegasus):
//  - bij het opstarten van de applicatie inloggen met de sleutel van deze koppeling (Login/Systeem, zie login-verklaring.ts)
//  - iedere 10 minuten opnieuw inloggen, voordat het access token verloopt (zie vernieuwSessie)
//  - is er toch geen sessie (inloggen mislukt, token verlopen), dan iedere minuut opnieuw proberen (bewaakSessie)
//  - krijgt een aanroep toch een 401, dan logt de APIService via ons opnieuw in en probeert het opnieuw
// Zonder sessie is de applicatie niet gezond: heartbeat STATUS_GOED onwaar en GET /Health 503 (zie gezondheid.ts).
@Injectable()
export class LoginService implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(LoginService.name);
    private loginBezig: Promise<boolean> | null = null;   // gelijktijdige login-aanroepen delen één poging

    constructor(private readonly configService: ConfigService,
                private readonly apiService: APIService) {
        this.apiService.setHerlogin(() => this.login());
    }

    // Inloggen met de sleutel van deze koppeling
    login(): Promise<boolean> {
        if (!this.loginBezig) {
            this.loginBezig = this.inloggenHelios().finally(() => this.loginBezig = null);
        }
        return this.loginBezig;
    }

    private async inloggenHelios(): Promise<boolean> {
        const {username, sleutelPath} = this.configService.get('Helios');

        try {
            if (!username || !sleutelPath) {
                throw new Error('HELIOS_USERNAME of HELIOS_SLEUTEL_PATH niet gezet');
            }
            const response: Response = await this.apiService.post('Login/Systeem',
                JSON.stringify({Verklaring: maakVerklaring(username, sleutelPath)}),
                new Headers({'Content-Type': 'application/json'}));
            const login: LoginTokenResponse = await response.json();
            const token = login?.Authentication?.AccessToken;
            if (!token) {
                throw new Error('Login/Systeem gaf geen access token, is HELIOS_URL een Helios.js api?');
            }
            this.apiService.setBearerToken(token);
            this.logger.verbose('Ingelogd bij Helios');
            return true;
        }
        catch (e) {
            this.apiService.setBearerToken();
            this.logger.error(`Inloggen bij Helios mislukt: ${e?.message ?? e?.beschrijving ?? JSON.stringify(e)}`);
            return false;
        }
    }

    // Bij het opstarten van de applicatie inloggen, zonder het opstarten op te houden. Lukt het niet, dan probeert
    // bewaakSessie het iedere minuut opnieuw. Vanaf nu telt de sessie mee voor de gezondheid (heartbeat, GET /Health)
    onApplicationBootstrap(): void {
        registreerControle(GEZONDHEID_HELIOS, () => (this.isIngelogd() ? null : 'Geen sessie met Helios'));
        void this.vernieuwSessie();
    }

    onApplicationShutdown(): void {
        verwijderControle(GEZONDHEID_HELIOS);
    }

    // Houd de sessie in leven: opnieuw inloggen voordat het access token verloopt. Helios.js geeft een koppeling geen
    // refresh token, iedere login met de sleutel geeft een nieuw access token.
    @Cron(VERNIEUW_CRON, { name: 'helios-sessie' })
    async vernieuwSessie(): Promise<boolean> {
        return this.login();   // gooit geen fout, logt zelf
    }

    // Geen sessie met Helios (inloggen mislukt, token verlopen)? Dan niet wachten op de volgende vernieuwSessie maar
    // meteen herstellen: zonder Helios kan de koppeling niets
    @Cron(BEWAAK_CRON, { name: 'helios-sessie-bewaken' })
    async bewaakSessie(): Promise<void> {
        if (!this.isIngelogd()) {
            await this.vernieuwSessie();
        }
    }

    // ingelogd = we hebben een access token dat nog niet verlopen is. Helios.js kan het toch weigeren (401),
    // dan herstelt de APIService de sessie
    isIngelogd(): boolean {
        return this.apiService.hasBearerToken();
    }
}
