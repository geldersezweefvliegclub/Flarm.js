import {KeyValueArray} from "../../common/utils";
import {ConfigService} from "@nestjs/config";
import {Injectable, Logger} from "@nestjs/common";

const REFRESH_COOKIE = 'Refresh';   // naam van de cookie met het refresh token (Helios.js LoginController)

const TOKEN_MARGE_MS = 30_000;   // token 30 seconden voor het verlopen al als verlopen beschouwen

// Verloopmoment (ms) uit de exp claim van een JWT, null als het token geen leesbare exp heeft
function leesVerloopmoment(token: string): number | null {
    try {
        const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp;
        return typeof exp === 'number' ? exp * 1000 : null;
    } catch {
        return null;
    }
}

@Injectable()
export class APIService {
    // query-parameter namen die nooit in plaintext gelogd mogen worden
    private static readonly SENSITIVE_PARAM_NAMES = ['token', 'password', 'wachtwoord', 'secret', 'apikey', 'api_key'];

    private readonly logger = new Logger(APIService.name);
    private readonly URL:string = 'http://localhost:4200/api/'
    private BearerToken: string | null = null;
    private tokenVerlooptOp: number | null = null;   // verloopmoment van het access token (ms), uit de JWT

    // Het refresh token. Helios.js stuurt het als httpOnly cookie mee met Login/Login en Login/refresh; een browser
    // bewaart die cookie zelf, wij bewaren hem hier en sturen hem mee met Login/refresh (zie vernieuwToken)
    private refreshCookie: string | null = null;

    // volledig opnieuw inloggen (LoginService.login), wordt door de LoginService geregistreerd
    private herlogin: (() => Promise<boolean>) | null = null;

    // lopend herstel van de sessie, gedeeld door gelijktijdige aanroepen die allemaal een 401 kregen
    private herstel: Promise<boolean> | null = null;

    constructor(private readonly configService: ConfigService) {
        const url = configService.get('Helios.url');
        if (url) this.URL = url;

        if (!this.URL.endsWith('/')) {
            this.URL += '/';
        }
    }

    // opslaan van de token die we met inloggen hebben verkregen; zonder token ook het refresh token vergeten
    setBearerToken(token?: string) {
        this.zetToken(token);
        if (!token) {
            this.refreshCookie = null;
        }
    }

    // Hebben we een access token dat nog niet verlopen is? Een verlopen token wordt hier vergeten (het refresh token
    // niet, daarmee kan de sessie nog vernieuwd worden).
    hasBearerToken(): boolean {
        this.tokenVerlopen();
        return !!this.BearerToken;
    }

    // Is het token verlopen (of verloopt het binnen TOKEN_MARGE_MS)? Dan het token vergeten en true teruggeven.
    private tokenVerlopen(): boolean {
        if (!this.BearerToken || this.tokenVerlooptOp === null || Date.now() < this.tokenVerlooptOp - TOKEN_MARGE_MS) {
            return false;
        }
        this.BearerToken = null;
        this.tokenVerlooptOp = null;
        this.logger.verbose('Access token verlopen');
        return true;
    }

    // Token opslaan, met het verloopmoment uit de exp claim van de JWT (Helios.js tekent hem, wij lezen hem alleen)
    private zetToken(token?: string): void {
        this.BearerToken = token || null;
        this.tokenVerlooptOp = token ? leesVerloopmoment(token) : null;
    }

    setHerlogin(herlogin: () => Promise<boolean>) {
        this.herlogin = herlogin;
    }

    // Nieuw access token ophalen met het refresh token (POST Login/refresh), zoals Pegasus dat ook doet. Helios.js
    // geeft daarbij ook een nieuw refresh token (sliding expiry), dus zolang we regelmatig vernieuwen blijven we
    // ingelogd zonder opnieuw met inlognaam en wachtwoord in te loggen.
    async vernieuwToken(): Promise<boolean> {
        if (!this.refreshCookie) {
            return false;
        }
        try {
            const response = await fetch(this.URL + 'Login/refresh', {
                method: 'POST',
                headers: {'Cookie': `${REFRESH_COOKIE}=${this.refreshCookie}`},
            });
            if (!response.ok) {
                this.logger.warn(`Token vernieuwen mislukt: ${response.status}`);
                return false;
            }
            this.bewaarRefreshCookie(response);
            const login = await response.json();
            const token = login?.Authentication?.AccessToken;
            if (!token) {
                return false;
            }
            this.zetToken(token);
            this.logger.verbose('Token vernieuwd');
            return true;
        }
        catch (e) {
            this.logger.warn(`Token vernieuwen mislukt: ${e?.message ?? e}`);
            return false;
        }
    }

    // Het access token is verlopen of ongeldig (401): eerst vernieuwen met het refresh token, lukt dat niet dan
    // volledig opnieuw inloggen. Gelijktijdige aanroepen delen één poging.
    private herstelSessie(): Promise<boolean> {
        if (!this.herstel) {
            this.herstel = (async () => {
                if (await this.vernieuwToken()) {
                    return true;
                }
                this.logger.warn('Helios-sessie verlopen, opnieuw inloggen...');
                return this.herlogin ? await this.herlogin() : false;
            })().finally(() => this.herstel = null);
        }
        return this.herstel;
    }

    // De Refresh cookie uit het antwoord van Login/Login of Login/refresh bewaren
    bewaarRefreshCookie(response: Response) {
        const cookies: string[] = (response.headers as any).getSetCookie?.() ?? [];
        for (const cookie of cookies) {
            const [naamWaarde] = cookie.split(';');
            const idx = naamWaarde.indexOf('=');
            if (naamWaarde.substring(0, idx).trim() === REFRESH_COOKIE) {
                this.refreshCookie = naamWaarde.substring(idx + 1).trim();
            }
        }
    }

    // Verstuur het request met het bearer token. Krijgen we een 401 terwijl we ons eigen token meestuurden, dan de
    // sessie herstellen (vernieuwen of opnieuw inloggen) en het request één keer opnieuw versturen. Niet voor de
    // Login/ endpoints zelf en niet als de aanroeper zelf een Authorization header meegeeft (Basic auth bij inloggen).
    private async verstuur(url: string, method: string, headers?: Headers, body?: string|FormData): Promise<Response> {
        const apiHeaders: Headers = headers ?? new Headers();
        // verlopen token (of herstel al bezig): eerst de sessie herstellen (vernieuwen of opnieuw inloggen), scheelt een 401
        if (!apiHeaders.has('Authorization') && !url.toLowerCase().startsWith('login/') && (this.tokenVerlopen() || this.herstel)) {
            await this.herstelSessie();
        }
        const eigenBearer = !apiHeaders.has('Authorization') && !!this.BearerToken;
        const verstuurdToken = this.BearerToken;
        if (eigenBearer) {
            apiHeaders.set('Authorization', "Bearer " + this.BearerToken);
        }
        else if (!apiHeaders.has('Authorization') && !url.toLowerCase().startsWith('login/')) {
            this.logger.warn(`Niet ingelogd, ${this.redactSensitiveParams(url)}`);
        }

        const heliosUrl = this.URL + url;
        this.logger.verbose(`${method} ${this.redactSensitiveParams(heliosUrl)}`);

        let response = await fetch(heliosUrl, {method, headers: apiHeaders, body});
        if (url.toLowerCase().startsWith('login/')) {
            this.bewaarRefreshCookie(response);
        }

        // is het token intussen al vernieuwd (door een gelijktijdige aanroep), dan direct opnieuw proberen
        if (response.status === 401 && eigenBearer && !url.toLowerCase().startsWith('login/') &&
            (this.BearerToken !== verstuurdToken || await this.herstelSessie())) {
            apiHeaders.set('Authorization', "Bearer " + this.BearerToken);
            response = await fetch(heliosUrl, {method, headers: apiHeaders, body});
        }
        return response;
    }

    async get(url: string, params?: KeyValueArray, headers?: Headers): Promise<Response> {
        if (params) {
            url = this.prepareEndpoint(url, params);
        }
        const response = await this.verstuur(url, 'GET', headers);
        if (!response.ok) {
            this.handleError(response, this.URL + url);
        }
        return response;
    }

    // Aanroepen post request om het aanmaken van nieuw record
    // Dit is een string voor JSON, of FormData voor foto's
    async post(url: string, body: string|FormData, headers?: Headers): Promise<Response> {
        const response = await this.verstuur(url, 'POST', headers, body);
        if (response.status != 200) {  // 200 is normaal voor post
            this.handleError(response, this.URL + url, body);
        }
        return response;
    }

    // Aanroepen put request om record te wijzigen
    async put(url: string, body: string, headers?: Headers): Promise<Response> {
        const response = await this.verstuur(url, 'PUT', headers, body);
        if (response.status != 200) {  // 200 is normaal voor put
            this.handleError(response, this.URL + url, body);
        }
        return response;
    }

    // Aanroepen delete request om record te verwijderen
    async delete(url: string, params: KeyValueArray): Promise<void> {
        if (params) {
            url = this.prepareEndpoint(url, params);
        }
        const response = await this.verstuur(url, 'DELETE');
        if (response.status != 204) { // 204 is normaal voor delete
            this.handleError(response, this.URL + url);
        }
    }

    // Aanroepen patch request om verwijderen record ongedaan te maken
    async patch(url: string, params: KeyValueArray): Promise<void> {
        if (params) {
            url = this.prepareEndpoint(url, params);
        }
        const response = await this.verstuur(url, 'PATCH');
        if (response.status != 202) {
            this.handleError(response, this.URL + url);
        }
    }

    // Zorgt dat gevoelige query-parameters (token, wachtwoord, ...) niet in plaintext in de logs
    // terechtkomen (bv. via een externe Seq-log-server). Overige parameters (ID's, datums, ...)
    // blijven zichtbaar, want die zijn vaak nuttig bij het debuggen van een falende aanroep.
    private redactSensitiveParams(url: string): string {
        const [path, query] = url.split('?');
        if (!query) return url;

        const redactedQuery = query.split('&').map((pair) => {
            const [key] = pair.split('=');
            const isSensitive = APIService.SENSITIVE_PARAM_NAMES.includes(key.toLowerCase());
            return isSensitive ? `${key}=***` : pair;
        }).join('&');

        return `${path}?${redactedQuery}`;
    }

    private prepareEndpoint(url: string, params: KeyValueArray): string {
        let args: string = "";

        // Loop vervolgens door het key:value object heen
        // Als het object op index 0 is, voeg vraagteken toe. Als object niet op de laatste plek staat, voeg & toe.
        Object.entries(params).forEach(([key, value]) => {
            if (args == "") {
                args = args.concat('?');
            } else {
                args = args.concat('&');
            }
            args = args.concat(`${key}=${value}`)
        })

        return url + args;
    }


    // Vul customer error  met http status code en de beschrijving uit X-Error-Message
    private handleError(response: Response, url: string, body?: string|FormData): void {
        let beschrijving = response.headers.get('X-Error-Message')      // Helios implementaie fout melding
        const redactedUrl = this.redactSensitiveParams(url);

        const error: any = {
            responseCode: response.status,
            beschrijving: beschrijving,
            url: redactedUrl,
            body: body
        }

        const errorMsg = `API call failed with status ${response.status} ${response.statusText} ${beschrijving} - URL: ${redactedUrl}${body ? ` - Body: ${body}` : ''}`;
        if (response.status !== 304) {
            this.logger.error(errorMsg);
        }
        throw error;
    }
}
