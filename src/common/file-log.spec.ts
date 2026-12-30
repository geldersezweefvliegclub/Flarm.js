// Test van het logbestand (LOGGER_FILE_DIR, LOGGER_FILE_LEVEL)
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as winston from 'winston';
import { maakFileTransports, seqNiveau } from './file-log';

const map = fs.mkdtempSync(path.join(os.tmpdir(), 'file-log-'));
const oud = { ...process.env };

afterEach(() => { process.env = { ...oud }; });
afterAll(() => fs.rmSync(map, { recursive: true, force: true }));

test('zonder LOGGER_FILE_DIR geen logbestand', () => {
  delete process.env.LOGGER_FILE_DIR;
  expect(maakFileTransports('app.log')).toEqual([]);
});

test('schrijft "<tijd>;<message>" met het niveau uit LOGGER_FILE_LEVEL, in een nieuwe directory', async () => {
  const dir = path.join(map, 'nieuw', 'log');
  Object.assign(process.env, { LOGGER_FILE_DIR: dir, LOGGER_FILE_LEVEL: 'verbose', LOGGER_LEVEL: 'info' });
  const [transport] = maakFileTransports('app.log');
  const logger = winston.createLogger({ level: 'info', format: winston.format.json(), transports: [transport] });

  logger.verbose('wel in het bestand');
  logger.debug('niet in het bestand');
  const klaar = new Promise((resolve) => transport.on('finish', resolve));
  logger.end();
  await klaar;

  // winston sluit het bestand vlak na 'finish'
  const bestand = path.join(dir, 'app.log');
  for (let i = 0; i < 100 && !(fs.existsSync(bestand) && fs.statSync(bestand).size); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(fs.readFileSync(bestand, 'utf8')).toMatch(/^\d\d:\d\d:\d\d\.\d{3};wel in het bestand\r?\n$/);
});

test('directory niet te gebruiken: melding en geen logbestand', () => {
  const bestand = path.join(map, 'bestand');
  fs.writeFileSync(bestand, '');
  process.env.LOGGER_FILE_DIR = path.join(bestand, 'log');
  const origineel = console.error;
  const meldingen: string[] = [];
  console.error = (m: string) => { meldingen.push(m); };
  try {
    expect(maakFileTransports('app.log')).toEqual([]);
  } finally {
    console.error = origineel;
  }
  expect(meldingen).toHaveLength(1);
});

test('verbose en debug gaan niet naar Seq, een strenger niveau blijft gelden', () => {
  for (const [niveau, verwacht] of [['error', 'error'], ['warn', 'warn'], ['info', 'info'], ['verbose', 'info'], ['debug', 'info'], ['silly', 'info'], ['', 'info']]) {
    process.env.LOGGER_LEVEL = niveau;
    expect(seqNiveau()).toBe(verwacht);
  }
});
