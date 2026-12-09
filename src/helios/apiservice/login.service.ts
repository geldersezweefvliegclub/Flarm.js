import {Base64} from 'js-base64';
import {APIService} from   "./api.service";
import {ConfigService} from "@nestjs/config";
import {Injectable, Logger} from "@nestjs/common";

// antwoord van Helios.js Login/Login en Login/refresh; het refresh token komt als cookie mee (zie APIService)
interface LoginTokenResponse {
    Authentication: { AccessToken: string; ExpiresInMs: number };
}

// Flarm.js blijft ingelogd bij Helios.js, net als de starttoren (Pegasus):
//  - bij het opstarten één keer inloggen met inlognaam en wachtwoord (Basic authentication, Login/Login)
//  - daarna regelmatig het access token vernieuwen met het refresh token (Login/refresh, zie vernieuwSessie)
//  - krijgt een aanroep toch een 401, dan vernieuwt de APIService het token en probeert het opnieuw
//  - alleen als vernieuwen niet lukt (bv. refresh token verlopen of Helios.js herstart) opnieuw inloggen
@Injectable()
export class LoginService  {
    private readonly logger = new Logger(LoginService.name);
    isLoggedIn: boolean = false;
    private loginBezig: Promise<boolean> | null = null;   // gelijktijdige login-aanroepen delen één poging

    constructor(private readonly configService: ConfigService,
                private readonly apiService: APIService) {
        this.apiService.setHerlogin(() => this.login());
    }

    // Volledig inloggen met inlognaam en wachtwoord
    login(): Promise<boolean> {
        if (!this.loginBezig) {
            this.loginBezig = this.doeLogin().finally(() => this.loginBezig = null);
        }
        return this.loginBezig;
    }

    private async doeLogin(): Promise<boolean> {
        const HeliosConfig = this.configService.get('Helios');
        const headers = new Headers({
            'Authorization': 'Basic ' + Base64.encode(`${HeliosConfig.username}:${HeliosConfig.password}`)
        });

        try {
            const response: Response = await this.apiService.get('Login/Login', undefined, headers);
            const login: LoginTokenResponse = await response.json();
            const token = login?.Authentication?.AccessToken;
            if (!token) {
                throw new Error('Login/Login gaf geen access token, is HELIOS_URL een Helios.js api?');
            }
            this.apiService.setBearerToken(token);
            this.isLoggedIn = true;
            this.logger.log('Ingelogd bij Helios');
            return true;
        }
        catch (e) {
            this.apiService.setBearerToken();
            this.isLoggedIn = false;
            this.logger.error(`Inloggen bij Helios mislukt: ${e?.message ?? e?.beschrijving ?? JSON.stringify(e)}`);
            return false;
        }
    }

    // Houd de sessie in leven: vernieuw het access token met het refresh token. Lukt dat niet, of zijn we nog niet
    // ingelogd, dan opnieuw inloggen.
    async vernieuwSessie(): Promise<boolean> {
        if (this.isLoggedIn && await this.apiService.vernieuwToken()) {
            return true;
        }
        if (this.isLoggedIn) {
            this.logger.warn('Token vernieuwen mislukt, opnieuw inloggen');
        }
        return this.login();
    }

    isIngelogd(): boolean {
        return this.isLoggedIn;
    }
}
