import {EventEmitter2} from '@nestjs/event-emitter';
import {Logger} from '@nestjs/common';
import {DateTime} from 'luxon';
import {HeliosInboundWorker} from './helios-inbound-worker';
import {HeliosOutboundWorker} from './helios-outbound-worker';
import {PegasusService} from '../pegasus/pegasus.service';
import {HeliosEvents} from '../shared/HeliosEvents';
import {WebSocketEvents} from '../shared/WebSocketEvents';
import {HeliosMqttEvent} from '../mqtt/mqtt.events';
import {HeliosStartDataset} from '../types/Helios';

const vandaag = DateTime.now().toISODate();

// Van een landing of een MQTT bericht van Helios.js tot de lokale cache en het bericht naar Pegasus
describe('start en landing', () => {
    let inbound: HeliosInboundWorker;
    let outbound: HeliosOutboundWorker;
    let updateStart: jest.Mock;
    let berichten: Record<string, unknown>[];

    const wacht = () => new Promise((r) => setImmediate(r));
    const mqtt = (start: object) => inbound.onStartlijstUpdated(new HeliosMqttEvent('aanpassen', null,
        // zoals Prisma het record levert
        {ID: 1, DATUM: `${vandaag}T00:00:00.000Z`, VELD_ID: 901, VLIEGTUIG_ID: 224, STARTTIJD: null, LANDINGSTIJD: null, ...start}, 1));

    beforeEach(() => {
        Logger.overrideLogger(false);
        const events = new EventEmitter2();
        updateStart = jest.fn().mockResolvedValue({ID: 1});
        const starts = {
            getStart: async () => ({ID: 1, STARTTIJD: '21:28', LANDINGSTIJD: null, OPMERKINGEN: 'checkvlucht'}),
            updateStart,
        };
        inbound = new HeliosInboundWorker(null, null, null, null, events, null, null, null);
        inbound.vliegveld = {ID: 901};
        outbound = new HeliosOutboundWorker(events, starts as never, null);
        const pegasus = new PegasusService(null, inbound, events);

        events.on(HeliosEvents.OnLandedRecorded, (id) => inbound.onLandedRecorded(id));
        events.on(HeliosEvents.OnLandedRecorded, (id, start) => pegasus.handleLandingRecordedEvent(id, start));
        berichten = [];
        events.on(WebSocketEvents.SendStartMessage, (m) => berichten.push(m));
    });

    it('stuurt na een landing de landingstijd naar Pegasus en haalt de start uit de cache', async () => {
        inbound.startsStore = [{ID: 1, VLIEGTUIG_ID: 224, STARTTIJD: '21:28', LANDINGSTIJD: null} as HeliosStartDataset];
        outbound.handleLandedReceivedEvent(1);
        await wacht();

        expect(updateStart).toHaveBeenCalledTimes(1);
        const {LANDINGSTIJD} = updateStart.mock.calls[0][0];
        expect(LANDINGSTIJD).toMatch(/^\d\d:\d\d$/);
        expect(berichten).toEqual([{START_ID: 1, STARTTIJD: '21:28', LANDINGSTIJD, OPMERKINGEN: 'checkvlucht'}]);
        expect(inbound.getStart(224)).toBeNull();
    });

    it('stuurt niets naar Pegasus als het opslaan van de landing mislukt', async () => {
        updateStart.mockResolvedValue(undefined);
        inbound.startsStore = [{ID: 1, VLIEGTUIG_ID: 224, STARTTIJD: '21:28', LANDINGSTIJD: null} as HeliosStartDataset];
        outbound.handleLandedReceivedEvent(1);
        await wacht();

        expect(berichten).toEqual([]);
        expect(inbound.getStart(224)?.ID).toBe(1);
    });

    it('verwerkt een nieuwe start en een starttijd uit MQTT', () => {
        mqtt({});
        expect(inbound.getStart(224)).toMatchObject({ID: 1, DATUM: vandaag, STARTTIJD: null});
        mqtt({STARTTIJD: '1970-01-01T21:28:00.000Z'});
        expect(inbound.startsStore).toHaveLength(1);
        expect(inbound.getStart(224).STARTTIJD).toBe('21:28');
    });

    it('haalt een gelande start uit MQTT uit de cache, ook als die er niet in stond', () => {
        mqtt({STARTTIJD: '1970-01-01T21:28:00.000Z'});
        const geland = {STARTTIJD: '1970-01-01T21:28:00.000Z', LANDINGSTIJD: '1970-01-01T21:34:00.000Z'};
        mqtt(geland);
        mqtt(geland);
        expect(inbound.startsStore).toEqual([]);
    });

    it('negeert starts van een andere dag of een ander veld', () => {
        mqtt({DATUM: '2020-01-01T00:00:00.000Z'});
        mqtt({VELD_ID: 1});
        expect(inbound.startsStore).toEqual([]);
    });
});
