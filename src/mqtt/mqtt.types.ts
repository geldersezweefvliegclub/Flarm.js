export type HeliosMqttType = 'aanpassen' | 'toevoegen' | 'verwijderen';

export interface RawHeliosMqttMessage {
  type: HeliosMqttType;
  table: string;
  data: RawHeliosMqttData;
  timestamp: string;
}

export interface RawHeliosMqttData {
  voor?: Record<string, unknown>[];
  data?: Record<string, unknown>;
  resultaat?: Record<string, unknown>[];
  record_id?: number;
  record_guid?: string | null;   // de GUID van het record, om het op te vragen bij Helios.js (GetObject?GUID=)
}

// topic waarop Helios.js zijn database wijzigingen publiceert
export const HELIOS_EVENTS_TOPIC = 'gezc/helios';

// topic waaronder iedere applicatie zijn heartbeat verstuurt: gezc/heartbeat/<applicatie>/<INSTANCE> (zie
// heartbeat.bericht.ts), retained. Helios.js luistert op gezc/heartbeat/#
export const HEARTBEAT_TOPIC = 'gezc/heartbeat';

export interface HeartbeatBericht {
  NAAM: string;                       // <applicatie>/<INSTANCE>
  STATUS_GOED: boolean;               // onwaar als er sinds de vorige heartbeat een fout gelogd is
  TIJD?: string;                      // ISO tijd van versturen; ontbreekt in de Last Will
  DETAILS: {
    UPTIME: number | null;            // uren, 1 decimaal; null in de Last Will
    VERSIE: string;                   // versie uit package.json
    LAATSTE_FOUT_TIJD: string | null; // ISO tijd van de laatste fout
    LAATSTE_FOUT: string | null;      // de laatste fout uit de log, "Heel veel fouten" of de reden van stoppen
  };
}
