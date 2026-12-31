import {KeyValueArray} from "../../common/utils";
import {ConfigService} from "@nestjs/config";
import {Injectable, Logger} from "@nestjs/common";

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

    // inloggen (LoginService.login), wordt door de LoginService geregistreerd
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

    // opslaan van de token die we met inloggen hebben verkregen, zonder token het token vergeten
    setBearerToken(token?: string) {
        this.zetToken(token);
    }

    // Hebben we een access token dat nog niet verlopen is? Een verlopen token wordt hier vergeten.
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

    // Het access token is verlopen of ongeldig (401): opnieuw inloggen. Gelijktijdige aanroepen delen één poging.
    private herstelSessie(): Promise<boolean> {
        if (!this.herstel) {
            this.herstel = (async () => {
                this.logger.warn('Helios-sessie verlopen, opnieuw inloggen...');
                return this.herlogin ? await this.herlogin() : false;
            })().finally(() => this.herstel = null);
        }
        return this.herstel;
    }

    // Verstuur het request met het bearer token. Krijgen we een 401 terwijl we ons eigen token meestuurden, dan de
    // sessie herstellen (opnieuw inloggen) en het request één keer opnieuw versturen. Niet voor de
    // Login/ endpoints zelf: daar hoort geen token bij.
    private async verstuur(url: string, method: string, headers?: Headers, body?: string|FormData): Promise<Response> {
        const apiHeaders: Headers = headers ?? new Headers();
        // een string is altijd JSON; zonder deze header stuurt fetch text/plain en leest Helios.js de body niet.
        // Bij FormData zet fetch de header zelf (met boundary)
        if (typeof body === 'string' && !apiHeaders.has('Content-Type')) {
            apiHeaders.set('Content-Type', 'application/json');
        }
        // verlopen token (of herstel al bezig): eerst de sessie herstellen (opnieuw inloggen), scheelt een 401
        if (!apiHeaders.has('Authorization') && !url.toLowerCase().startsWith('login/') && (this.tokenVerlopen() || this.herstel)) {
            await this.herstelSessie();
        }
        const eigenBearer = !url.toLowerCase().startsWith('login/') && !apiHeaders.has('Authorization') && !!this.BearerToken;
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
        if (!response.ok) {  // 200 is normaal voor post, 201 als Helios.js een record heeft aangemaakt (Aanmelden)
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
        const logBody = url.toLowerCase().includes('/login/') ? '***' : body;   // verklaring van Login/Systeem niet loggen

        const error: any = {
            responseCode: response.status,
            beschrijving: beschrijving,
            url: redactedUrl,
            body: logBody
        }

        const errorMsg = `API call failed with status ${response.status} ${response.statusText} ${beschrijving} - URL: ${redactedUrl}${body ? ` - Body: ${logBody}` : ''}`;
        if (response.status !== 304) {
            this.logger.error(errorMsg);
        }
        throw error;
    }
}
