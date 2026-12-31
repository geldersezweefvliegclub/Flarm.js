import {EventEmitter} from 'node:events';
import {Logger} from '@nestjs/common';
import {ConfigService} from '@nestjs/config';
import {EventEmitter2} from '@nestjs/event-emitter';
import {FlarmEvents} from '../shared/FlarmEvents';
import {FlarmData, FlarmOgnService} from './flarm-ogn.service';
import {OgnRecorder} from './ogn-recorder';

// Nep TCP-verbinding: de test vuurt zelf de events van net.Socket af
class NepSocket extends EventEmitter {
    connect = jest.fn();
    write = jest.fn();
    end = jest.fn();

    // zo doet Node het ook: na een error volgt altijd een close
    storing() {
        this.emit('error', new Error('ECONNRESET'));
        this.emit('close', true);
    }
}

const mockSockets: NepSocket[] = [];
jest.mock('net', () => ({
    ...jest.requireActual('net'),
    Socket: jest.fn(() => {
        const socket = new NepSocket();
        mockSockets.push(socket);
        return socket;
    }),
}));

const bericht = (flarmId: string) =>
    `FLR${flarmId}>OGFLR,qAS,EHTL:/101500h5203.60N/00556.40E'090/050/A=001000 !W00! id06${flarmId} +100fpm +0.0rot`;

describe('FlarmOgnService', () => {
    let service: FlarmOgnService;
    let opgenomen: string[];
    let ontvangen: string[];

    beforeEach(() => {
        jest.useFakeTimers();
        Logger.overrideLogger(false);
        mockSockets.length = 0;
        const instellingen = {'OGN': {aprsServer: 'aprs', aprsPort: 14580}, 'Vliegveld.hoogte': 48};
        const config = {get: (naam: string) => instellingen[naam]} as unknown as ConfigService;
        opgenomen = [];
        ontvangen = [];
        const recorder = {record: (regel: string) => opgenomen.push(regel)} as unknown as OgnRecorder;
        const events = new EventEmitter2();
        events.on(FlarmEvents.DataReceived, (data: FlarmData) => ontvangen.push(data.flarmId));
        service = new FlarmOgnService(config, events, recorder);
        service.onModuleInit();
        jest.advanceTimersByTime(15000);
    });

    afterEach(() => {
        service.onModuleDestroy();
        jest.useRealTimers();
    });

    it('maakt na een netwerkfout precies één nieuwe verbinding', () => {
        expect(mockSockets).toHaveLength(1);
        for (let storing = 1; storing <= 3; storing++) {
            mockSockets[mockSockets.length - 1].storing();
            jest.advanceTimersByTime(4999);
            expect(mockSockets).toHaveLength(storing);
            jest.advanceTimersByTime(1);
            expect(mockSockets).toHaveLength(storing + 1);
        }
    });

    it('verbindt opnieuw als de server de verbinding zonder fout sluit', () => {
        mockSockets[0].emit('close', false);
        jest.advanceTimersByTime(5000);
        expect(mockSockets).toHaveLength(2);
    });

    it('verbindt niet opnieuw na het afsluiten van de applicatie', () => {
        service.onModuleDestroy();
        mockSockets[0].emit('close', false);
        jest.advanceTimersByTime(60000);
        expect(mockSockets).toHaveLength(1);
    });

    it('laat een geplande herverbinding vervallen bij het afsluiten', () => {
        mockSockets[0].storing();
        service.onModuleDestroy();
        jest.advanceTimersByTime(60000);
        expect(mockSockets).toHaveLength(1);
    });

    const stuur = (...blokken: string[]) =>
        blokken.forEach((blok) => mockSockets[mockSockets.length - 1].emit('data', Buffer.from(blok)));

    it('voegt een bericht samen dat over meerdere blokken verdeeld is', () => {
        const [a, b, c] = ['AAAAA1', 'AAAAA2', 'AAAAA3'].map(bericht);
        stuur(a.slice(0, 20), a.slice(20, 50), a.slice(50) + '\r\n' + b.slice(0, 30), b.slice(30) + '\r\n', c + '\r\n');
        expect(ontvangen).toEqual(['AAAAA1', 'AAAAA2', 'AAAAA3']);
        expect(opgenomen).toEqual([a, b, c]);
    });

    it('verwerkt de berichten na een afgebroken commentaarregel', () => {
        stuur('# aprsc 2.1', '.19\r\n', bericht('AAAAA1') + '\r\n', bericht('AAAAA2') + '\r\n');
        expect(ontvangen).toEqual(['AAAAA1', 'AAAAA2']);
    });

    it('verwerkt de berichten na een blok dat net voor het regeleinde ophoudt', () => {
        stuur(bericht('AAAAA1'), '\r\n', bericht('AAAAA2') + '\r\n', bericht('AAAAA3') + '\r\n');
        expect(ontvangen).toEqual(['AAAAA1', 'AAAAA2', 'AAAAA3']);
    });

    it('gooit een half bericht van een verbroken verbinding weg', () => {
        stuur('# aprsc 2.1');
        mockSockets[0].storing();
        jest.advanceTimersByTime(5000);
        stuur(bericht('AAAAA1') + '\r\n');
        expect(ontvangen).toEqual(['AAAAA1']);
    });
});
