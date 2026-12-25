import {ConfigService} from '@nestjs/config';
import {Logger} from '@nestjs/common';
import {generateKeyPairSync, KeyObject, verify} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, Server} from 'node:http';
import {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {APIService} from './api.service';
import {LoginService} from './login.service';

// Inloggen bij een nep Helios.js met de sleutel van de koppeling (Login/Systeem), en opnieuw inloggen na een 401
describe('LoginService', () => {
    const map = mkdtempSync(path.join(tmpdir(), 'helios-sleutel-'));
    const schrijf = (naam: string): {pad: string, publicKey: KeyObject} => {
        const {privateKey, publicKey} = generateKeyPairSync('ed25519');
        const pad = path.join(map, naam);
        writeFileSync(pad, privateKey.export({type: 'pkcs8', format: 'pem'}) as string);
        return {pad, publicKey};
    };
    const goed = schrijf('goed.pem');
    const anders = schrijf('anders.pem');

    let server: Server;
    let url: string;
    let logins: number;
    let geldigToken: string;

    const bytes = (tekst: string, codering?: BufferEncoding) => new Uint8Array(Buffer.from(tekst, codering));
    const geldig = (verklaring: string): boolean => {
        const [kop, inhoud, handtekening] = verklaring.split('.');
        const claims = JSON.parse(Buffer.from(inhoud, 'base64url').toString());
        return claims.sub === 'flarm' && claims.iss === 'flarm' && claims.aud === 'helios' && claims.exp - claims.iat <= 60 &&
            verify(null, bytes(`${kop}.${inhoud}`), goed.publicKey, bytes(handtekening, 'base64url'));
    };
    const maak = (sleutelPath: string) => {
        const config = new ConfigService({Helios: {url, username: 'flarm', sleutelPath}});
        const api = new APIService(config);
        return {api, login: new LoginService(config, api)};
    };

    beforeAll(async () => {
        Logger.overrideLogger(false);
        server = createServer(async (req, res) => {
            let body = '';
            for await (const deel of req) body += deel;
            const auth = req.headers.authorization;
            if (req.method === 'POST' && req.url === '/Login/Systeem') {
                if (auth || !geldig(JSON.parse(body).Verklaring)) { res.statusCode = 401; return void res.end(); }
                geldigToken = `access-${++logins}`;
                return void res.end(JSON.stringify({Authentication: {AccessToken: geldigToken}}));
            }
            res.statusCode = auth === `Bearer ${geldigToken}` ? 200 : 401;
            res.end('{}');
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
        await new Promise<void>((r) => server.close(() => r()));
        rmSync(map, {recursive: true, force: true});
    });
    beforeEach(() => { logins = 0; geldigToken = ''; });

    it('logt in met een verklaring en na een 401 opnieuw', async () => {
        const {api, login} = maak(goed.pad);
        expect(await login.login()).toBe(true);
        expect((await api.get('Startlijst/GetObjects')).status).toBe(200);
        expect(logins).toBe(1);

        geldigToken = 'verlopen';
        await Promise.all([api.get('Startlijst/GetObjects'), api.get('Types/GetObjects')]);
        expect(logins).toBe(2);
        expect(await login.vernieuwSessie()).toBe(true);
        expect(logins).toBe(3);
    });

    it('onbekende sleutel of ontbrekend bestand: geen sessie', async () => {
        for (const pad of [anders.pad, '/bestaat/niet.pem', '']) {
            const {login} = maak(pad);
            expect(await login.login()).toBe(false);
            expect(login.isIngelogd()).toBe(false);
        }
        expect(logins).toBe(0);
    });
});
