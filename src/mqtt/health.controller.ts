import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import { HeartbeatService } from './heartbeat.service';
import { HeartbeatBericht } from './mqtt.types';
import { healthStatus } from './health';

// GET /Health, zonder inloggen: het heartbeat bericht, met HTTP 200 als STATUS_GOED en anders 503 (zie health.ts)
@Controller('Health')
export class HealthController {
  constructor(private readonly heartbeatService: HeartbeatService) {}

  @Get()
  health(@Res({ passthrough: true }) res: Response): HeartbeatBericht {
    const bericht = this.heartbeatService.health();
    res.status(healthStatus(bericht));
    return bericht;
  }
}
