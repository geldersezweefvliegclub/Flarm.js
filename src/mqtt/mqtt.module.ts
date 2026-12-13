import { Module } from '@nestjs/common';
import { MqttService } from './mqtt.service';
import { HeartbeatService } from './heartbeat.service';
import { HealthController } from './health.controller';

@Module({
  controllers: [HealthController],      // GET /Health: dezelfde status als de heartbeat
  providers: [MqttService, HeartbeatService],
  exports: [MqttService],
})
export class MqttModule {}
