import {ConfigService} from '@nestjs/config';
import {APIService} from './api.service';

// Helios.js leest de body alleen als de Content-Type klopt, zonder header stuurt fetch een string als text/plain
describe('APIService', () => {
    let verstuurd: Request;
    let status: number;
    let api: APIService;

    beforeEach(() => {
        status = 200;
        jest.spyOn(global, 'fetch').mockImplementation(async (url: string, init: RequestInit) => {
            verstuurd = new Request(url, init);
            return new Response('{}', {status});
        });
        api = new APIService(new ConfigService({Helios: {url: 'http://helios:3000'}}));
        api.setBearerToken('token');
    });
    afterEach(() => jest.restoreAllMocks());

    it('stuurt een JSON body van post en put als application/json, met het token', async () => {
        for (const methode of ['post', 'put'] as const) {
            await api[methode]('Startlijst/SaveObject', '{"ID":1}');
            expect(verstuurd.headers.get('Content-Type')).toBe('application/json');
            expect(verstuurd.headers.get('Authorization')).toBe('Bearer token');
            expect(await verstuurd.json()).toEqual({ID: 1});
        }
    });

    it('laat een meegegeven Content-Type staan', async () => {
        await api.post('Test/Post', '{}', new Headers({'Content-Type': 'application/vnd.test+json'}));
        expect(verstuurd.headers.get('Content-Type')).toBe('application/vnd.test+json');
    });

    it('laat fetch de header van FormData zelf zetten, met boundary', async () => {
        const form = new FormData();
        form.append('naam', 'foto');
        await api.post('Test/Foto', form);
        expect(verstuurd.headers.get('Content-Type')).toMatch(/^multipart\/form-data; boundary=/);
    });

    it('stuurt geen Content-Type zonder body', async () => {
        await api.get('Startlijst/GetObjects');
        expect(verstuurd.headers.has('Content-Type')).toBe(false);
    });

    it('ziet 201 (record aangemaakt) bij een post als gelukt', async () => {
        status = 201;
        await expect(api.post('AanwezigVliegtuigen/Aanmelden', '{}')).resolves.toMatchObject({status: 201});
    });

    it('geeft een fout bij een geweigerde post', async () => {
        status = 400;
        await expect(api.post('AanwezigVliegtuigen/Aanmelden', '{}')).rejects.toMatchObject({responseCode: 400});
    });
});
