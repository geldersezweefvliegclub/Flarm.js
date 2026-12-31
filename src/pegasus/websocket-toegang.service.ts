import {Injectable, Logger} from '@nestjs/common';
import {ConfigService} from '@nestjs/config';

// Reden van een weigering. Pegasus krijgt hem in connect_error (err.data.code) en bepaalt daarmee wat het doet:
// token vernieuwen, later opnieuw proberen of stoppen. Tegenhanger in Pegasus: flarm-input.service.ts
export enum WeigerCode {
    TOKEN_ONGELDIG = 'TOKEN_ONGELDIG',              // geen token, verlopen of geweigerd door Helios.js
    GEEN_RECHTEN = 'GEEN_RECHTEN',                  // geldig token, maar geen starttoren
    HELIOS_ONBEREIKBAAR = 'HELIOS_ONBEREIKBAAR',    // kon het token niet controleren
}

export class ToegangGeweigerd extends Error {
    readonly data: { code: WeigerCode };            // socket.io stuurt message en data naar de client

    constructor(code: WeigerCode, melding: string) {
        super(melding);
        this.data = {code};
    }
}

const TIMEOUT_MS = 10_000;
const JWT_VORM = /^[\w-]+\.[\w-]+\.[\w-]+$/;

// Controleert het Helios access token waarmee Pegasus de websocket opent. Helios.js doet de controle (GetUserInfo), zo
// heeft Flarm.js het geheim waarmee de tokens ondertekend worden niet nodig.
// Bewust niet via de APIService: die logt een geweigerd token als ERROR, en iedere ERROR geeft een heartbeat.
@Injectable()
export class WebsocketToegangService {
    private readonly logger = new Logger(WebsocketToegangService.name);
    private readonly url: string;

    constructor(configService: ConfigService) {
        this.url = `${configService.get<string>('Helios.url').replace(/\/+$/, '')}/Login/GetUserInfo`;
    }

    // Geeft het moment (ms) waarop het token verloopt, of gooit ToegangGeweigerd
    async controleer(token: unknown): Promise<number> {
        const verlooptOp = this.leesVerloopmoment(token);
        if (verlooptOp === null || verlooptOp <= Date.now()) {      // scheelt een aanroep van Helios.js
            throw new ToegangGeweigerd(WeigerCode.TOKEN_ONGELDIG, 'Token ontbreekt of is verlopen');
        }

        let userinfo: { isStarttoren?: boolean } | undefined;
        try {
            const response = await fetch(this.url, {
                headers: {Authorization: `Bearer ${token}`},
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            if (response.status === 401 || response.status === 403) {
                throw new ToegangGeweigerd(WeigerCode.TOKEN_ONGELDIG, 'Token geweigerd door Helios');
            }
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            userinfo = (await response.json())?.Userinfo;
        }
        catch (e) {
            if (e instanceof ToegangGeweigerd) {
                throw e;
            }
            this.logger.warn(`Token niet te controleren bij Helios: ${e?.message}`);
            throw new ToegangGeweigerd(WeigerCode.HELIOS_ONBEREIKBAAR, 'Helios is niet bereikbaar');
        }

        if (userinfo?.isStarttoren !== true) {
            throw new ToegangGeweigerd(WeigerCode.GEEN_RECHTEN, 'Alleen voor de starttoren');
        }
        return verlooptOp;
    }

    // exp claim van de JWT. Alleen lezen, de handtekening controleert Helios.js
    private leesVerloopmoment(token: unknown): number | null {
        if (typeof token !== 'string' || !JWT_VORM.test(token)) {
            return null;
        }
        try {
            const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())?.exp;
            return typeof exp === 'number' ? exp * 1000 : null;
        }
        catch {
            return null;
        }
    }
}
