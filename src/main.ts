import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { maakAccessLog } from './common/access-log';
import { WinstonModule } from 'nest-winston';
import * as winston from 'winston';
import { HeartbeatTransport } from './mqtt/heartbeat.transport';
import { APPLICATIE } from './mqtt/heartbeat.bericht';
import { maakFileTransports, seqNiveau } from './common/file-log';
import {SeqTransport} from "@datalust/winston-seq";

/**
 * Create a logger for the application using Winston instead of the built-in nestjs logger.
 * Allows for logging to multiple transports, such as the console and Seq, or modifying the log format.
 */
const createLogger = () => WinstonModule.createLogger({
  level: process.env.LOGGER_LEVEL || 'info',
  format: winston.format.combine(   /* This is required to get errors to log with stack traces. See https://github.com/winstonjs/winston/issues/1498 */
      winston.format.errors({stack: true}),
      winston.format.json(),
  ),
  defaultMeta: {
    Application: APPLICATIE,
    Instance: process.env.INSTANCE || 'Local',
    Environment: process.env.NODE_ENV || 'Local',
  },
  transports: [
    new HeartbeatTransport(),          // iedere ERROR geeft een heartbeat (zie HeartbeatService)
    new winston.transports.Console({
      level: 'info',                   // verbose en debug gaan alleen naar het logbestand
      format: winston.format.combine(
          winston.format.colorize({
            all: true,
          }),
          winston.format.simple(),
      ),
    }),
    ...maakFileTransports('flarm.log'),   // alleen als LOGGER_FILE_DIR gezet is
    ...(process.env.LOGGER_SERVER_URL ? [new SeqTransport({
      level: seqNiveau(),
      serverUrl: process.env.LOGGER_SERVER_URL,
      apiKey: process.env.LOGGER_API_KEY,
      onError: ((e: Error) => {
        console.error(e);
      }),
      handleExceptions: true,
      handleRejections: true,
    })] : []),
  ],
});

const logger = createLogger();

// Vangnet: zonder dit stopt Node.js het hele proces bij een onverwachte fout (bv. een Helios-
// aanroep die faalt zonder dat er ergens een .catch op zit). Dit voorkomt dat de hele applicatie
// (Flarm-verwerking, websockets, ...) onderuitgaat door één enkele, geïsoleerde fout.
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', reason instanceof Error ? reason.stack : String(reason));
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception', err.stack);
});

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger
  });

  // Achter een reverse proxy (Nginx Proxy Manager) is req.ip anders het adres van de proxy. Met TRUST_PROXY (bijv. 1)
  // neemt Express het echte adres van de client uit X-Forwarded-For, o.a. voor de access log
  if (process.env.TRUST_PROXY !== undefined) {
    app.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY);
  }

  // Access log van alle HTTP requests in het combined formaat, als ACCESS_LOG_DIR gezet is (zie access-log.ts)
  const accessLog = maakAccessLog();
  if (accessLog) {
    app.use(accessLog);
  }
  // bij SIGTERM/SIGINT netjes afsluiten: de HeartbeatService meldt dan nog "Applicatie gestopt"
  app.enableShutdownHooks();
  await app.listen(3000);
}
bootstrap();
