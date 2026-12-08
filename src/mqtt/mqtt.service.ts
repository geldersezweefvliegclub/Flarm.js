import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as mqtt from 'mqtt';
import { lastWill } from './heartbeat.bericht';
import { HELIOS_EVENTS_TOPIC, RawHeliosMqttMessage } from './mqtt.types';
import { MQTT_AANWEZIG, MQTT_DAGINFO, MQTT_STARTLIJST, MQTT_VLIEGTUIGEN, HeliosMqttEvent, MQTT_VERBONDEN } from './mqtt.events';

// Deze service luistert naar een MQTT-broker waarop Helios (de start administratiesoftware) meldingen
// publiceert zodra er in de database iets wijzigt (toevoegen/aanpassen/verwijderen van een start,
// vliegtuig, daginfo, aanwezig vliegtuig, ...). Dit is de "push"-tegenhanger van de periodieke ophaal-
// cronjobs in helios-inbound-worker.ts: zo hoeft de rest van de applicatie niet te wachten tot de
// volgende polling-ronde om een wijziging te zien. Elk MQTT-bericht wordt vertaald naar een intern
// event (MQTT_STARTLIJST/MQTT_VLIEGTUIGEN/MQTT_DAGINFO/MQTT_AANWEZIG) waar andere services op kunnen
// reageren met @OnEvent(...).
// wachttijd tussen pogingen om een verbroken verbinding met de broker te herstellen
const RECONNECT_PERIOD = 5000;

@Injectable()
export class MqttService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MqttService.name);
  private client!: mqtt.MqttClient;

  constructor(
    private readonly configService: ConfigService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  // Wordt één keer aangeroepen zodra de hele applicatie is opgestart. Zet de verbinding met de
  // MQTT-broker op en abonneert zich op het geconfigureerde topic. Is er geen broker-URL geconfigureerd,
  // dan wordt MQTT simpelweg overgeslagen (de applicatie kan ook zonder MQTT werken, dan vallen we
  // terug op de periodieke polling in helios-inbound-worker.ts).
  onApplicationBootstrap(): void {
    const brokerUrl = this.configService.get<string>('MQTT.brokerUrl');
    if (!brokerUrl) {
      this.logger.warn('MQTT.brokerUrl niet gezet, MQTT staat uit (alleen periodiek ophalen uit Helios, geen heartbeat)');
      return;
    }

    const topic    = this.configService.get<string>('MQTT.topic');
    const username = this.configService.get<string>('MQTT.username') || undefined;
    const password = this.configService.get<string>('MQTT.password') || undefined;

    // de mqtt-library regelt zelf automatisch herverbinden bij verbindingsverlies
    // na een verbroken verbinding herstelt de mqtt-library hem zelf, iedere RECONNECT_PERIOD ms. Valt de verbinding
    // onverwacht weg, dan verstuurt de broker namens ons de Last Will: een heartbeat met STATUS_GOED = false
    this.client = mqtt.connect(brokerUrl, { username, password, reconnectPeriod: RECONNECT_PERIOD, will: lastWill() });

    this.client.on('connect', () => {
      this.logger.log(`Connected to MQTT broker: ${brokerUrl}`);
      this.eventEmitter.emit(MQTT_VERBONDEN);
      // pas ná een geslaagde (her)verbinding opnieuw abonneren, dat moet bij elke reconnect opnieuw
      this.client.subscribe(topic, (err) => {
        if (err) {
          this.logger.error(`Failed to subscribe to ${topic}: ${err.message}`);
        } else {
          this.logger.log(`Subscribed to topic: ${topic}`);
        }
      });
    });

    // elk binnenkomend bericht op het geabonneerde topic doorgeven aan de verwerkingslogica
    this.client.on('message', (receivedTopic, payload) => {
      this.handleMessage(receivedTopic, payload);
    });

    this.client.on('error', (err) => {
      this.logger.error(`MQTT error: ${err.message}`);
    });

    this.client.on('offline', () => {
      this.logger.warn(`MQTT broker niet bereikbaar, opnieuw verbinden iedere ${RECONNECT_PERIOD / 1000} seconden`);
    });

    this.client.on('disconnect', () => {
      // alleen loggen; de mqtt-library probeert zelf op de achtergrond opnieuw te verbinden
      this.logger.warn('MQTT connection lost');
    });
  }

  // is er nu een verbinding met de broker?
  isVerbonden(): boolean {
    return this.client?.connected ?? false;
  }

  // verstuurt een bericht als JSON op een topic (bijv. de heartbeat), zonder verbinding een fout. Met retain bewaart
  // de broker het bericht als laatste van dit topic
  async publishRaw(topic: string, bericht: unknown, retain = false): Promise<void> {
    if (!this.isVerbonden()) {
      throw new Error('Geen verbinding met de MQTT broker');
    }
    await this.client.publishAsync(topic, JSON.stringify(bericht), { qos: 0, retain });
  }

  // bij het afsluiten van de applicatie de MQTT-verbinding netjes sluiten
  onApplicationShutdown(): void {
    this.client?.end();
  }

  // Verdeelt een binnengekomen bericht per topic. Alleen gezc/helios wordt verwerkt; andere topics (bv.
  // gezc/heartbeat bij een abonnement op gezc/+) hebben een ander formaat en worden genegeerd
  private handleMessage(topic: string, payload: Buffer): void {
    switch (topic) {
      case HELIOS_EVENTS_TOPIC: this.handleHeliosMessage(topic, payload); break;
      default:
        this.logger.debug(`No handler for topic: ${topic}`);
    }
  }

  // Verwerkt één binnengekomen Helios-bericht: parsen, omzetten naar een intern HeliosMqttEvent, en op
  // basis van de databasetabel waar de wijziging in Helios plaatsvond doorsturen als het bijbehorende
  // interne event. Andere services (bv. helios-inbound-worker.ts) luisteren op die interne events om
  // hun eigen lokale cache (startsStore, vliegtuigenStore, ...) direct bij te werken.
  private handleHeliosMessage(topic: string, payload: Buffer): void {
    // Helios stuurt de payload als JSON-tekst; bij corrupte/onverwachte inhoud negeren we het bericht
    let raw: RawHeliosMqttMessage;
    try {
      raw = JSON.parse(payload.toString());
    } catch {
      this.logger.error(`Invalid JSON on ${topic}: ${payload.toString()}`);
      return;
    }

    this.logger.verbose(`MQTT: ${raw.type} on ${raw.table} (id: ${raw.data.record_id})`);

    // 'voor' = de rij zoals die was vóór de wijziging (bij toevoegen: leeg), 'resultaat' = de rij ná de
    // wijziging (bij verwijderen: leeg). Helios stuurt deze als arrays met telkens één element, vandaar [0].
    const event = new HeliosMqttEvent(
      raw.type,
      (raw.data.voor?.[0]      ?? null) as Record<string, unknown> | null,
      (raw.data.resultaat?.[0] ?? null) as Record<string, unknown> | null,
      raw.data.record_id,
    );

    // op basis van de gewijzigde databasetabel het juiste interne event uitsturen; onbekende tabellen
    // interesseren ons niet en worden alleen gelogd (geen fout, kan bewust zijn als Helios meer tabellen
    // publiceert dan wij gebruiken)
    switch (raw.table) {
      case 'oper_startlijst':        this.eventEmitter.emit(MQTT_STARTLIJST,  event); break;
      case 'ref_vliegtuigen':        this.eventEmitter.emit(MQTT_VLIEGTUIGEN, event); break;
      case 'oper_daginfo':           this.eventEmitter.emit(MQTT_DAGINFO,     event); break;
      case 'oper_aanwezig_vliegtuigen': this.eventEmitter.emit(MQTT_AANWEZIG, event); break;
      default:
        this.logger.debug(`No handler for table: ${raw.table}`);
    }
  }
}
