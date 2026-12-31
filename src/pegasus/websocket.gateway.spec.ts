import {INestApplication, Logger} from '@nestjs/common';
import {ConfigService} from '@nestjs/config';
import {EventEmitterModule} from '@nestjs/event-emitter';
import {Test} from '@nestjs/testing';
import {createServer, Server} from 'node:http';
import {AddressInfo} from 'node:net';
import {io, Socket} from 'socket.io-client';
import {WebsocketGateway} from './websocket.gateway';
import {WebsocketToegangService} from './websocket-toegang.service';

// Verbinden met de echte gateway en een nep Helios.js, die de rol uit het token haalt
describe('WebsocketGateway', () => {
    let helios: Server;
    let app: INestApplication;
    let url: string;
    let aanroepen: number;
    let heliosStatus: number;
    const clients: Socket[] = [];

    const token = (rol: string, geldigMs = 60_000) => {
        const deel = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
        return `${deel({alg: 'HS256'})}.${deel({rol, exp: (Date.now() + geldigMs) / 1000})}.handtekening`;
    };
    const verbind = (auth: object, transport: 'websocket' | 'polling' = 'websocket') => {
        const client = io(url, {transports: [transport], auth, reconnection: false, forceNew: true});
        clients.push(client);
        return client;
    };
    // 'verbonden' of de code van de weigering
    const uitkomst = (client: Socket) => new Promise<string>((resolve) => {
        client.on('connect', () => resolve('verbonden'));
        client.on('connect_error', (e: Error & {data?: {code: string}}) => resolve(e.data?.code ?? 'transport'));
    });

    beforeAll(async () => {
        Logger.overrideLogger(false);
        helios = createServer((req, res) => {
            aanroepen++;
            const {rol} = JSON.parse(Buffer.from(req.headers.authorization.split('.')[1], 'base64url').toString());
            res.statusCode = req.url !== '/Login/GetUserInfo' ? 404 : rol === 'vals' ? 401 : heliosStatus;
            res.end(JSON.stringify({Userinfo: {isStarttoren: rol === 'starttoren'}}));
        });
        await new Promise<void>((r) => helios.listen(0, '127.0.0.1', r));
        const heliosUrl = `http://127.0.0.1:${(helios.address() as AddressInfo).port}/`;

        const module = await Test.createTestingModule({
            imports: [EventEmitterModule.forRoot()],
            providers: [WebsocketGateway, WebsocketToegangService,
                {provide: ConfigService, useValue: new ConfigService({Helios: {url: heliosUrl}})}],
        }).compile();
        app = module.createNestApplication();
        await app.listen(0, '127.0.0.1');
        url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    });
    beforeEach(() => { aanroepen = 0; heliosStatus = 200; });
    afterEach(() => { clients.splice(0).forEach((c) => c.disconnect()); });
    afterAll(async () => {
        await app.close();
        await new Promise<void>((r) => helios.close(() => r()));
    });

    it('starttoren mag verbinden en krijgt berichten', async () => {
        const client = verbind({token: token('starttoren')});
        const bericht = new Promise((r) => client.on('flarm', r));
        expect(await uitkomst(client)).toBe('verbonden');
        app.get(WebsocketGateway).SendFlarmMessage({flarmID: 'ABC'});
        expect(await bericht).toEqual({flarmID: 'ABC'});
    });

    it('zonder bruikbaar token geweigerd, zonder Helios aan te roepen', async () => {
        for (const auth of [{}, {token: 'onzin'}, {token: 123}, {token: token('starttoren', -1000)}]) {
            expect(await uitkomst(verbind(auth))).toBe('TOKEN_ONGELDIG');
        }
        expect(aanroepen).toBe(0);
    });

    it('geweigerd door Helios, geen starttoren of Helios kapot', async () => {
        expect(await uitkomst(verbind({token: token('vals')}))).toBe('TOKEN_ONGELDIG');
        expect(await uitkomst(verbind({token: token('lid')}))).toBe('GEEN_RECHTEN');
        heliosStatus = 500;
        expect(await uitkomst(verbind({token: token('starttoren')}))).toBe('HELIOS_ONBEREIKBAAR');
    });

    it('een geweigerde client ontvangt geen berichten', async () => {
        const goed = verbind({token: token('starttoren')});
        const fout = verbind({token: token('lid')});
        const ontvangen = jest.fn();
        fout.on('flarm', ontvangen);
        await Promise.all([uitkomst(goed), uitkomst(fout)]);
        const bericht = new Promise((r) => goed.on('flarm', r));
        app.get(WebsocketGateway).SendFlarmMessage({flarmID: 'ABC'});
        await bericht;
        expect(ontvangen).not.toHaveBeenCalled();
    });

    it('verbreekt de verbinding als het token verloopt', async () => {
        const client = verbind({token: token('starttoren', 700)});
        const verbroken = new Promise((r) => client.on('disconnect', r));
        expect(await uitkomst(client)).toBe('verbonden');
        expect(await verbroken).toBe('io server disconnect');
    });

    // Zo werkt Pegasus (flarm-input.service.ts): na weigeren of verbreken is de socket niet active en verbindt het zelf opnieuw
    it('de client kan na weigeren en verbreken opnieuw verbinden met een nieuw token', async () => {
        let huidig = token('vals');
        const client = io(url, {transports: ['websocket'], forceNew: true, auth: (geef) => geef({token: huidig})});
        clients.push(client);
        expect(await uitkomst(client)).toBe('TOKEN_ONGELDIG');
        expect(client.active).toBe(false);

        huidig = token('starttoren', 700);
        const verbroken = new Promise((r) => client.once('disconnect', r));
        client.connect();
        expect(await uitkomst(client)).toBe('verbonden');
        expect(await verbroken).toBe('io server disconnect');
        expect(client.active).toBe(false);

        huidig = token('starttoren');
        client.connect();
        expect(await uitkomst(client)).toBe('verbonden');
    });

    it('alleen het websocket transport', async () => {
        expect(await uitkomst(verbind({token: token('starttoren')}, 'polling'))).toBe('transport');
    });
});
