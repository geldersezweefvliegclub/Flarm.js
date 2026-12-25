import { randomUUID } from 'crypto';

interface FlarmConfig { // Define the configuration interface
    OGN: {
        simulator: string
        aprsServer: string;
        aprsPort: number;
        aprsUser: string;
        aprsPass: string;
        aprsName: string;
        aprsVersion: string;
        aprsFilter: string;
    }
    Helios: {
        url: string;
        username: string;
        sleutelPath: string;    // bestand met de privésleutel (Ed25519, PEM) waarmee flarm.js inlogt
    }
    MQTT: {
        brokerUrl: string;
        topic: string;
        username: string;
        password: string;
    }
    Vliegveld: {
        code: string;
        hoogte: number;
        GeoJSON: string;    // pad naar GeoJSON met per feature properties.banen; leeg = geen geofence
    }
}
// Leest een env-variabele; lege waarde telt als niet gezet
const env = (name: string, fallback: string = ''): string => {
    const value = process.env[name];
    return value !== undefined && value !== '' ? value : fallback;
}

export default () => {
    // Alle configuratie komt uit de omgeving (.env), net als bij de andere applicaties
    const flarmConfig: FlarmConfig = {
        OGN: {
            simulator: env('OGN_SIMULATOR') || null,
            aprsServer: env('OGN_APRS_SERVER', 'aprs.glidernet.org'),
            aprsPort: Number(env('OGN_APRS_PORT', '14580')),
            aprsUser: env('OGN_APRS_USER', randomUUID().split('-')[0].toUpperCase()),
            aprsPass: env('OGN_APRS_PASS', '-'),
            aprsName: 'node-ogn',
            aprsVersion: "0.0.1",
            aprsFilter: env('OGN_APRS_FILTER', 'r/52.06/5.94/150'),
        },
        Helios: {
            url: env('HELIOS_URL', 'http://helios:3000'),
            username: env('HELIOS_USERNAME'),
            sleutelPath: env('HELIOS_SLEUTEL_PATH'),
        },
        MQTT: {
            brokerUrl: env('MQTT_BROKER_URL'),
            topic: env('MQTT_TOPIC', 'gezc/helios'),
            username: env('MQTT_USERNAME'),
            password: env('MQTT_PASSWORD'),
        },
        Vliegveld: {
            code: env('VLIEGVELD_CODE', 'EHTL'),
            hoogte: Number(env('VLIEGVELD_HOOGTE', '80')),
            GeoJSON: env('VLIEGVELD_GEOJSON'),
        }
    }

    return flarmConfig;
};
