import {DateTime} from 'luxon';
import {APIService} from './api.service';
import {LoginService} from './login.service';
import {StorageService} from '../../common/storage.service';
import {naarApiTijd, StartsService} from './starts.service';

describe('StartsService', () => {
    const vandaag = DateTime.now().toISODate();
    const GUID = '01a2cda3-a5f4-75b0-b8d3-5c768e59bab8';

    // wat updateStart naar Helios.js stuurt
    const verstuurd = async (start: object) => {
        const put = jest.fn().mockResolvedValue(new Response('{}'));
        const service = new StartsService({put} as unknown as APIService, {} as LoginService, {} as StorageService);
        await service.updateStart({GUID, ...start});
        return JSON.parse(put.mock.calls[0][1]);
    };

    it('stuurt start- en landingstijd als ISO 8601, zonder verschuiving door de tijdzone', async () => {
        expect(await verstuurd({ID: 1, STARTTIJD: '21:14'})).toEqual({ID: 1, GUID, STARTTIJD: `${vandaag}T21:14:00Z`});
        expect(await verstuurd({ID: 1, LANDINGSTIJD: '21:20'})).toEqual({ID: 1, GUID, LANDINGSTIJD: `${vandaag}T21:20:00Z`});
    });

    it('stuurt geen tijden mee als die niet gewijzigd zijn', async () => {
        expect(await verstuurd({ID: 1, SLEEP_HOOGTE: 500})).toEqual({ID: 1, GUID, SLEEP_HOOGTE: 500});
    });

    it('laat het bericht van de aanroeper ongewijzigd (gaat als HH:mm naar de cache en Pegasus)', async () => {
        const start = {ID: 1, STARTTIJD: '21:14'};
        await verstuurd(start);
        expect(start.STARTTIJD).toBe('21:14');
    });

    it('kent ook tijden met seconden en complete ISO 8601 tijden', () => {
        expect(naarApiTijd('21:14:30')).toBe(`${vandaag}T21:14:30Z`);
        expect(naarApiTijd('2026-12-31T21:14:00Z')).toBe('2026-12-31T21:14:00Z');
    });
});
